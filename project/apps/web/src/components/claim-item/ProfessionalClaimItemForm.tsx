"use client";

import { claimInterestStart, NAFAKA_MONTHLY_REQUIRED } from "@/lib/nafaka-months";
import { monthLabel } from "@/lib/nafaka-month-label";
import { requestedInstrumentCommission } from "@/lib/instrument-commission";
import { OpeningClaimDeclarationFields, type OpeningIlamInfo } from "./opening/OpeningClaimDeclarationFields";
import {
  OFFICE_NO_INTEREST_NOTE,
  OFFICE_NO_INTEREST_REASON,
  OPENING_INTEREST_DISPOSITION_NOTES,
  asksJudgmentInterestSource,
  isAttorneyFeeKind,
  normalizeOpeningClaimDeclaration,
  officeNoInterestApplies,
  openingInterestDisposition,
  type OpeningClaimDeclaration,
  type OpeningInterestDisposition,
} from "@/lib/case-opening-claims";
import { isPrincipalClaimKalemTuru, mapClaimKalemTuruToDueType } from "@/lib/case-due-payload";
import { useState, useEffect, useCallback, useId, useRef } from "react";
import { caseClaimCurrencyMatches, CASE_CLAIM_CURRENCY_MESSAGE } from "@/lib/case-claim-currency";
import {
  Calculator,
  Receipt,
  FileText,
  CreditCard,
  Shield,
  ChevronDown,
  ChevronRight,
  Check,
  AlertCircle,
  RefreshCw,
  Clock,
  Info,
} from "lucide-react";
import { api, TemplateData } from "@/lib/api";
import { interestTypeOptions, useInterestTypeCatalog } from "@/lib/interest-type-catalog";
import { parseRateRows, scheduleSegments, trDay, type RateRowForm } from "@/lib/claim-rate-records";
import { claimPresentmentProblem, documentedPresentmentDay, PRESENTMENT_MISSING_NOTE, PRESENTMENT_SOURCE_EXAMPLE, withoutCopiedPresentmentDay } from "@/lib/presentment-day";
import { RateScheduleRows } from "./RateScheduleRows";
import { Ttk1530Fields, ttk1530FormOf, type Ttk1530Form } from "./Ttk1530Fields";
import { UnverifiedInterestNotice } from "@/components/interest/UnverifiedInterestNotice";
import { InterestTypeNotes } from "@/components/interest/InterestTypeNotes";
import { InterestPeriodTable, type InterestPeriodRow } from "@/components/interest/InterestPeriodTable";
import { buildCekPreviewRequest, CHECK_PENALTY_DRAFT_NOTICE, type CheckPenaltyPreviewDebtor } from "@/lib/check-penalty-formation";
import { LimitationBanner, LimitationStatus } from "@/components/limitation/LimitationWarningModal";
import { LimitationWarningTrail } from "@/components/limitation/LimitationWarningTrail";
import { limitationCheckInputOf, limitationKeyOf, newLimitationWarningId, type LimitationCheckInput, type LimitationWarningRef } from "@/components/limitation/limitation-warnings";
import { 
  resolveInterestType, 
  getDefaultCommercialStatus,
  InterestTypeCode,
  InterestTypeResult,
  INTEREST_TYPE_LABELS,
  mapUiToApiInterestType,
  hasSplitInterestSelection,
  isUserRateInterestType,
  SPLIT_INTEREST_MESSAGE,
} from "@/lib/interest-type-resolver";

// ============================================================================
// TAKİP TİPİ KONFİGÜRASYONU
// ============================================================================
interface TakipTipiConfig {
  label: string;
  /** Varsayılan faiz türü - resolveInterestType ile override edilebilir */
  faizTuru: string;
  tazminatOrani: number;
  komisyonOrani: number;
  zorunluAlanlar: string[];
  ekBilgiler: string | null;
  donemsel?: boolean;
  /** Varsayılan olarak ticari iş mi? */
  defaultCommercial?: boolean;
  /** false: öneri yeniden hesaplanınca kullanıcının seçtiği tür ezilmez. Seçim listesini kapatmaz. */
  canOverrideInterest?: boolean;
}

const TAKIP_TIPI_CONFIG: Record<string, TakipTipiConfig> = {
  CEK: {
    label: "Çek",
    faizTuru: "TICARI_DEGISEN", // öneri: avans istenebilir (3095 s.K. m.2/2)
    tazminatOrani: 0.10,
    komisyonOrani: 0.003,
    zorunluAlanlar: ["tutar", "vadeTarihi", "cekSeriNo", "bankaVeSube"],
    ekBilgiler: "cekBilgileri",
    defaultCommercial: true,
    canOverrideInterest: false, // öneri değişse de kullanıcının seçtiği tür ezilmez
  },
  SENET: {
    label: "Senet/Bono",
    faizTuru: "TICARI_DEGISEN", // öneri: avans istenebilir (3095 s.K. m.2/2)
    tazminatOrani: 0,
    komisyonOrani: 0.003,
    zorunluAlanlar: ["tutar", "vadeTarihi"],
    ekBilgiler: "senetBilgileri",
    defaultCommercial: true,
    canOverrideInterest: false, // öneri değişse de kullanıcının seçtiği tür ezilmez
  },
  KIRA: {
    label: "Kira Alacağı",
    faizTuru: "YASAL", // Varsayılan yasal, tacir kira ilişkisinde avans faizi seçilebilir
    tazminatOrani: 0,
    komisyonOrani: 0,
    zorunluAlanlar: ["tutar", "vadeTarihi"],
    ekBilgiler: null,
    donemsel: true,
    defaultCommercial: false, // Kullanıcı belirler - tacir kira ilişkisinde ticari seçilebilir
    canOverrideInterest: true, // Tacir kira ilişkisinde avans faizi seçilebilir
  },
  ILAM: {
    label: "İlam Asıl Alacağı",
    faizTuru: "YASAL", // Varsayılan yasal, ticari iş ise kullanıcı değiştirebilir
    tazminatOrani: 0,
    komisyonOrani: 0,
    zorunluAlanlar: ["tutar", "vadeTarihi"],
    ekBilgiler: "ilamBilgileri",
    defaultCommercial: false, // Kullanıcı belirler - ticari iş ise ticari faiz seçilebilir
    canOverrideInterest: true, // İlamlı takipte faiz türü değiştirilebilir
  },
  // İLAM YAN ALACAK KALEMLERİ
  ILAM_ISLEMIS_FAIZ: {
    label: "İşlemiş Faiz (Dava-İlam Arası)",
    faizTuru: "YOK", // Kendi içinde faiz işlemez
    tazminatOrani: 0,
    komisyonOrani: 0,
    zorunluAlanlar: ["tutar"],
    ekBilgiler: null,
    canOverrideInterest: false,
  },
  ILAM_YARGILAMA_GIDERI: {
    label: "Yargılama Giderleri",
    faizTuru: "YASAL",
    tazminatOrani: 0,
    komisyonOrani: 0,
    zorunluAlanlar: ["tutar"],
    ekBilgiler: null,
    canOverrideInterest: true,
  },
  ILAM_VEKALET_UCRETI: {
    label: "Karşı Taraf Vekalet Ücreti",
    faizTuru: "YASAL",
    tazminatOrani: 0,
    komisyonOrani: 0,
    zorunluAlanlar: ["tutar"],
    ekBilgiler: null,
    canOverrideInterest: true,
  },
  // ── PR-i2: GENEL FER'İ / MASRAF KALEMLERİ (standalone; tüm takip türlerinde) ──
  MASRAF: {
    label: "Masraf",
    faizTuru: "YASAL",
    tazminatOrani: 0,
    komisyonOrani: 0,
    zorunluAlanlar: ["tutar"],
    ekBilgiler: null,
    canOverrideInterest: true,
  },
  YARGILAMA_GIDERI: {
    label: "Yargılama Gideri",
    faizTuru: "YASAL",
    tazminatOrani: 0,
    komisyonOrani: 0,
    zorunluAlanlar: ["tutar"],
    ekBilgiler: null,
    canOverrideInterest: true,
  },
  VEKALET_UCRETI: {
    label: "Vekalet Ücreti",
    faizTuru: "YASAL",
    tazminatOrani: 0,
    komisyonOrani: 0,
    zorunluAlanlar: ["tutar"],
    ekBilgiler: null,
    canOverrideInterest: true,
  },
  ISLEMIS_FAIZ: {
    label: "İşlemiş Faiz",
    faizTuru: "YOK", // Kalemin kendisi faizdir; create-case köprüsü ayrı faiz intent'i üretmez.
    tazminatOrani: 0,
    komisyonOrani: 0,
    zorunluAlanlar: ["tutar"],
    ekBilgiler: null,
    canOverrideInterest: false,
  },
  CEZAI_SART: {
    label: "Cezai Şart",
    faizTuru: "YASAL",
    tazminatOrani: 0,
    komisyonOrani: 0,
    zorunluAlanlar: ["tutar"],
    ekBilgiler: null,
    canOverrideInterest: true,
  },
  HARC: {
    label: "Harç",
    faizTuru: "YASAL",
    tazminatOrani: 0,
    komisyonOrani: 0,
    zorunluAlanlar: ["tutar"],
    ekBilgiler: null,
    canOverrideInterest: true,
  },
  DIGER_FERI: {
    label: "Diğer Fer'i Alacak",
    faizTuru: "YASAL",
    tazminatOrani: 0,
    komisyonOrani: 0,
    zorunluAlanlar: ["tutar"],
    ekBilgiler: null,
    canOverrideInterest: true,
  },
  // NAFAKA ÖZEL KALEMLERİ
  NAFAKA_BIRIKIMIS: {
    label: "Birikmiş Nafaka",
    faizTuru: "YASAL",
    tazminatOrani: 0,
    komisyonOrani: 0,
    zorunluAlanlar: ["tutar", "vadeTarihi"],
    ekBilgiler: null,
    donemsel: true,
    defaultCommercial: false,
    canOverrideInterest: false, // Nafaka için yasal faiz zorunlu
  },
  NAFAKA_ISLEYECEK: {
    label: "İşleyecek Nafaka",
    faizTuru: "YASAL",
    tazminatOrani: 0,
    komisyonOrani: 0,
    zorunluAlanlar: ["tutar"],
    ekBilgiler: null,
    donemsel: true,
    defaultCommercial: false,
    canOverrideInterest: false,
  },
  FATURA: {
    label: "Fatura Alacağı",
    faizTuru: "TICARI_DEGISEN", // Varsayılan ticari, akdi oran varsa değişir
    tazminatOrani: 0,
    komisyonOrani: 0,
    zorunluAlanlar: ["tutar", "vadeTarihi"],
    ekBilgiler: "faturaBilgileri",
    defaultCommercial: true,
    canOverrideInterest: true,
  },
  ASIL_ALACAK: {
    label: "Genel Alacak",
    faizTuru: "YASAL", // Varsayılan yasal, ticari iş ise kullanıcı değiştirebilir
    tazminatOrani: 0,
    komisyonOrani: 0,
    zorunluAlanlar: ["tutar", "vadeTarihi"],
    ekBilgiler: null,
    defaultCommercial: false, // Kullanıcı belirler - İflas Adi dahil
    canOverrideInterest: true,
  },
  // ═══════════════════════════════════════════════════════════════════════════
  // EK KALEM TÜRLERİ
  // ═══════════════════════════════════════════════════════════════════════════
  AIDAT: {
    label: "Aidat / Site Gideri",
    faizTuru: "AKDI", // Kat Mülkiyeti Kanunu gereği aylık %5 (yıllık %60) uygulanabilir
    tazminatOrani: 0,
    komisyonOrani: 0,
    zorunluAlanlar: ["tutar", "vadeTarihi"],
    ekBilgiler: null,
    donemsel: true,
    defaultCommercial: false,
    canOverrideInterest: true, // Yasal faiz de seçilebilir
  },
  KREDI: {
    label: "Kredi Alacağı",
    faizTuru: "AKDI", // Kredi sözleşmesindeki oran
    tazminatOrani: 0,
    komisyonOrani: 0,
    zorunluAlanlar: ["tutar", "vadeTarihi"],
    ekBilgiler: null,
    defaultCommercial: true,
    canOverrideInterest: true,
  },
  BANKA: {
    label: "Banka Alacağı (İİK 68)",
    faizTuru: "AKDI", // Genel kredi sözleşmesindeki oran
    tazminatOrani: 0,
    komisyonOrani: 0,
    zorunluAlanlar: ["tutar", "vadeTarihi"],
    ekBilgiler: null,
    defaultCommercial: true,
    canOverrideInterest: true,
  },
  IPOTEK: {
    label: "İpotek Alacağı",
    faizTuru: "AKDI", // İpotek akit tablosundaki oran
    tazminatOrani: 0,
    komisyonOrani: 0,
    zorunluAlanlar: ["tutar", "vadeTarihi"],
    ekBilgiler: null,
    defaultCommercial: true,
    canOverrideInterest: true,
  },
  REHIN: {
    label: "Rehin Alacağı",
    faizTuru: "AKDI", // Rehin sözleşmesindeki oran
    tazminatOrani: 0,
    komisyonOrani: 0,
    zorunluAlanlar: ["tutar", "vadeTarihi"],
    ekBilgiler: null,
    defaultCommercial: true,
    canOverrideInterest: true,
  },
};

// PR-i3: ILAM_YAN_ALACAK_TURLERI + nested yan-alacak girişi EMEKLİ → standalone fer'i kalemler (tek-kaynak).

// Nafaka ilamında eklenebilecek kalemler
const NAFAKA_YAN_ALACAK_TURLERI = [
  { value: "NAFAKA_BIRIKIMIS", label: "Birikmiş Nafaka (Ödenmeyen Aylar)", zorunlu: false },
  { value: "NAFAKA_ISLEYECEK", label: "İşleyecek Nafaka", zorunlu: false },
];

const CURRENCY_OPTIONS = [
  { value: "TRY", label: "TL", symbol: "₺" },
  { value: "USD", label: "USD", symbol: "$" },
  { value: "EUR", label: "EUR", symbol: "€" },
  { value: "GBP", label: "GBP", symbol: "£" },
  { value: "CHF", label: "CHF", symbol: "CHF" },
];

// ============================================================================
// INTERFACES
// ============================================================================
interface AlacakKalemi {
  id: string;
  /** R06 / S30: bu tarih ve tür için oluşan zamanaşımı uyarısının kaydı; hesaba ve dosya gövdesine girmez. */
  limitationWarning?: LimitationWarningRef;
  /** Zamanaşımı denetiminden sonuç alınan son tür ve tarih; bugünkü değerden farklıysa kalem denetlenmemiştir. */
  limitationCheckedKey?: string;
  kalemTuru: string;
  toplamTutar: number;
  bakiyeTutar: number;
  currency: string;
  vadeTarihi: string;
  takipOncesiFaiz: string;
  takipSonrasiFaiz: string;
  faizOrani: number | null;
  /** Dönemden döneme değişen sözleşme oranı; dosya açılışında onaya gider (case-opening-claims.ts). */
  oranCizelgesi?: RateRowForm[];
  /** Faiz türü TTK 1530 iken yazılan koşullar; dosya açılışında onaya gider. */
  ttk1530?: Ttk1530Form;
  faizsizGerekce: string;
  hesaplanmisFaiz: boolean;
  aciklama: string;
  // Çek bilgileri
  cekBilgileri?: {
    ibrazTarihi: string;
    /** İbraz gününün dayanağı (S41); yoksa gün faize esas alınmaz. */
    ibrazDayanagi?: string;
    duzenlemeYeri: string;
    cekSeriNo: string;
    hesapNo: string;
    bankaVeSube: string;
    cekiImzalayanlar: string;
    // K3-L Faz 2b: çek karşılıksız çıktı mı + tarihi (çek tazminatı yalnız bu bilgiyle hesaplanır)
    karsiliksiz?: boolean;
    karsiliksizTarihi?: string;
  };
  /** Aylık nafaka (S27): ay anahtarı ve o ayın faiz başlangıcı. */
  nafakaAnahtari?: string;
  nafakaFaizBaslangici?: string;
  /** Kambiyo komisyonu istendi mi (S25); işaretlenmeden hesaba da dosyaya da girmez. */
  kambiyoKomisyonu?: boolean;
  // K3-L Faz 2b: sunucudan alınan TASLAK tazminat önizlemesi (hash açılışta talebe bağlanır)
  cekTazminatOnizleme?: { durum: string; previewHash: string; tutar: number | null; aciklama: string } | null;
  // Senet bilgileri
  senetBilgileri?: {
    duzenlemeYeri: string;
    duzenlemeTarihi: string;
    senetNo?: string; // PR-2b-2: manuel SENET → CaseInstrument.documentNo
  };
  // İlam bilgileri
  ilamBilgileri?: {
    mahkemeAdi: string;
    esasNo: string;
    kararNo: string;
    ilamTarihi: string;
    davaTarihi?: string; // İşlemiş faiz hesabı için
    faizTuruIlamda?: string; // İlamda belirtilen faiz türü
    kesinlesmeTarihi?: string; // Yalnız kayıt; faiz başlangıcı buradan türetilmez
  };
  // Açılış beyanları (vekâlet ücreti kaynağı, ilam kaynağı, "faiz işler" beyanı, borçlu sorumluluğu seçimi)
  acilisBeyani?: OpeningClaimDeclaration;
  // Fatura bilgileri
  faturaBilgileri?: {
    faturaNo: string;
    faturaTarihi: string;
  };
  // Kira bilgileri (PR-2c-2: dönem)
  kiraBilgileri?: {
    donemBaslangic: string;
    donemBitis: string;
  };
  // Nafaka bilgileri
  nafakaBilgileri?: {
    aylikTutar: number;
    baslangicAyi: string; // YYYY-MM formatında
    bitisAyi?: string; // Birikmiş nafaka için
  };
}

// PR-i3: IlamYanAlacak interface EMEKLİ (nested yan-alacak state kaldırıldı).

interface HesapOzetiSatir {
  key: string;
  label: string;
  tutar: number;
  bold?: boolean;
  color?: string;
  /** Masraf önizlemesi alınamadı: `tutar` 0 yer tutucudur, GERÇEK SIFIR DEĞİLDİR (tüketiciler 0'ı tutar saymamalı). */
  hesaplanamadi?: boolean;
  /**
   * Dosya açılışında bu satır hesaba KATILMAZ (onay bekleyen ya da faiz durumu belirlenmemiş faiz): tutar yerine bu
   * kısa neden yazılır; `tutar` 0 yer tutucudur ve toplamlara eklenmemiştir.
   */
  kapsamDisi?: string;
  /** İşlemiş faiz satırında hesabın dayandığı dönem; taslak belgeye bu yazılır. */
  donem?: { interestStartDate: string; interestEndDate: string };
}

interface Props {
  caseType?: string;
  formCode?: string;
  currency?: string;
  takipTuruCode?: string;
  mahiyetKodu?: string; // Wizard'dan gelen mahiyet kodu (FATURA, KIRA, CEK, SENET, vb.)
  documentSource?: "ILAM" | "KAMBIYO" | "SOZLESME" | "VEKALETNAME" | null;
  onItemsChange?: (items: any[]) => void;
  initialItems?: any[];
  takipTarihi?: string;
  borcluSayisi?: number;
  fileNumber?: string;
  executionOffice?: { name: string; city: string; uyapCode?: string };
  creditors?: Array<{ clientId?: string; type: 'INDIVIDUAL' | 'COMPANY'; name: string; identityNo?: string; taxNo?: string; taxOffice?: string; address?: string }>;
  lawyers?: Array<{ name: string; barNumber: string; barCity: string; address?: string }>;
  debtors?: Array<{ type: 'INDIVIDUAL' | 'COMPANY'; name: string; identityNo?: string; taxNo?: string; taxOffice?: string; address?: string; city?: string; district?: string; addressNotice?: string; noUsableAddress?: boolean; role?: string }>;
  /** K3-L Faz 2b: dosya borçluları (rol + lehine aval) — çek tazminatı taslak önizlemesinde sorumlu kümesi için */
  caseDebtors?: CheckPenaltyPreviewDebtor[];
  /**
   * K3-L KP-11: hesap tarihi dışarıdan (sihirbaz taslağından) yönetilir. Verilirse form bu değeri kullanır ve
   * değişikliği `onHesapTarihiChange` ile bildirir; yeniden açılışta tarih bugüne taşınmaz. Verilmezse varsayılan
   * Türkiye takvimine göre bugün.
   */
  hesapTarihi?: string;
  onHesapTarihiChange?: (value: string) => void;
  /**
   * Yeni dosya formu: kalemin açılış beyanları (vekâlet ücreti kaynağı, ilam bilgisi, "faiz işler" beyanı, borçlu
   * sorumluluğu seçimi). Verilmezse bu alanlar gösterilmez. Beyanlar kalemle birlikte `onItemsChange` ile döner.
   */
  openingDeclarations?: {
    debtors: ReadonlyArray<{ debtorId: string; name: string }>;
    /** Kalem türü için beyan alınamıyorsa nedeni (ör. evrak kaydına yönlenen çek / senet); alınabiliyorsa null. */
    unavailableReason?: (kalemTuru: string) => string | null;
    /** Listedeki son kalem: kullanıcı isterse ilam bilgisi, faiz beyanı ve sorumluluk seçimi buradan kopyalanır. */
    copySource?: { label: string; kalemTuru?: string; acilisBeyani?: unknown; ilamBilgileri?: OpeningIlamInfo | null } | null;
  };
}

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

/**
 * ⚠️ TEK KAYNAK PRENSİBİ - LOKAL HESAPLAMA KALDIRILDI
 * 
 * Tüm faiz ve masraf hesaplamaları artık backend API'lerinden yapılmaktadır:
 * - Faiz hesabı: interest-engine API (preview endpoint)
 * - Masraf/harç: fee-engine API (preview endpoint)
 * - Vekalet ücreti: fee-engine/attorney-fee API
 * 
 * API erişilemezse → "Hesaplanamadı" gösterilir, TAHMİN YAPILMAZ.
 * 
 * @see ARCHITECTURE.md - Source of Truth Matrix
 * @see docs/single-source-of-truth-architecture.md
 * @see lib/api/interest-engine.ts
 * @see lib/api/fee-engine.ts
 */

import { interestEngineApi, InterestTypeCode as EngineInterestTypeCode, InterestPreviewResponse } from '@/lib/api/interest-engine';
import { feeEngineApi, FeePreviewResponse, type FeePreviewParaBirimiDurumu } from '@/lib/api/fee-engine';
import type { ParaBirimiAlani } from '@/hooks/useCaseCalculation';
import { CASE_FORM_SELECTION_REQUIRED_FOR_DOCUMENT_MESSAGE } from '@/lib/case-wizard-form-selection';
import { requiresFixedRate } from '@shared/types';
import { turkeyToday } from "@/lib/turkey-calendar";
import { DraftIdentityCaseSelect } from './DraftIdentityCaseSelect';
import { isCorporateParty, partyIdentityFields } from "@/lib/client-display";

/**
 * Y-17: taslak takip talebinin Word, PDF ve XML çıktısı taraf kimliğini aynı alanlarla taşır (etiket kimlik türüne göre basılır).
 * Y-60: müvekkil listesi numaraları maskeli döndürür; maskeli değer kimlik numarası gibi basılmaz. Kayıtlı müvekkilde
 * numara yerine `clientId` gider; tam numarayı, görme yetkisi olan kişinin belgesine sunucu yazar (16-A).
 */
function draftPartyIdentity(party: any): { clientId?: string; identityNo: string; taxNo: string; taxOffice: string } {
  const { identityNo, taxNo } = partyIdentityFields(party);
  if (identityWrittenByServer(party)) return { clientId: party.clientId, identityNo: '', taxNo: '', taxOffice: '' };
  if (hasMaskedIdentity(party)) return { identityNo: '', taxNo: '', taxOffice: '' };
  return { identityNo, taxNo, taxOffice: taxNo ? party.taxOffice || party.vergiDairesi || '' : '' };
}

/** Y-60: kayıtlı müvekkilin tam numarası ekranda yok; belgeye sunucu yazar. */
function identityWrittenByServer(party: any): boolean {
  const { identityNo, taxNo } = partyIdentityFields(party);
  return !!party.clientId && (hasMaskedIdentity(party) || !(identityNo || taxNo));
}

/** Y-60: tarafın belgeye gidecek numarası maskeli mi (`123****90`)? */
function hasMaskedIdentity(party: any): boolean {
  const { identityNo, taxNo } = partyIdentityFields(party);
  return (identityNo || taxNo).includes('*');
}

/**
 * Backend API'den faiz preview hesaplama (TEK KAYNAK)
 * 
 * API erişilemezse { success: false } döner - TAHMİN YAPILMAZ.
 */
const hesaplaFaizFromBackend = async (
  tutar: number,
  faizTuru: string,
  baslangic: string,
  bitis: string,
  // Kullanıcının yazdığı yıllık yüzde; yalnız sabit oranlı türde gönderilir
  sabitOran?: number | null,
  // Kalemin para birimi (istek dövizli kalem için "TRY" bildirmez); verilmezse eski davranış
  paraBirimi: string = 'TRY'
): Promise<InterestPreviewResponse> => {
  // Başlangıç bitişten önce değilse faiz işleyecek gün yoktur (sunucu bu aralığı INVALID_DATE_RANGE ile reddeder)
  if (!tutar || !baslangic || !bitis || faizTuru === "YOK" || baslangic.slice(0, 10) >= bitis.slice(0, 10)) {
    return { 
      success: true, 
      data: { estimatedInterest: 0, currentRate: 0, days: 0, segments: [], interestType: EngineInterestTypeCode.LEGAL_3095 },
      cached: false 
    };
  }

  const interestType = mapUiToApiInterestType(faizTuru as InterestTypeCode) as EngineInterestTypeCode;
  
  return interestEngineApi.preview({
    principalAmount: tutar,
    currency: paraBirimi,
    interestType,
    startDate: baslangic,
    endDate: bitis,
    fixedRate: requiresFixedRate(interestType) && sabitOran != null ? sabitOran : undefined,
  });
};

/** Sözleşme oranı dönemden döneme değişen kalem mi? */
const cizelgeKullanilir = (kalem: AlacakKalemi, faizTuru: string): boolean => isUserRateInterestType(faizTuru) && (kalem.oranCizelgesi?.length ?? 0) > 0;

/**
 * Kalemin faiz ön izlemesi. Oran dönemleri yazılmışsa her dönem kendi oranıyla sunucuya hesaplatılır; oranı olmayan gün
 * varsa hesap durur ve o günler yazılır (tek orana ya da komşu döneme düşülmez).
 */
const onIzlemeFaizi = async (kalem: AlacakKalemi, faizTuru: string, baslangic: string, bitis: string): Promise<InterestPreviewResponse> => {
  const tekOran = (bas: string, bit: string, oran: number | null) => hesaplaFaizFromBackend(kalem.bakiyeTutar, faizTuru, bas, bit, oran, kalem.currency);
  const [bas, bit] = [baslangic?.slice(0, 10), bitis?.slice(0, 10)];
  if (!cizelgeKullanilir(kalem, faizTuru) || !bas || !bit || bas >= bit) return tekOran(baslangic, bitis, kalem.faizOrani);
  const hata = (message: string): InterestPreviewResponse => ({ success: false, cached: false, error: { code: "INVALID_INPUT", message } });
  const satirlar = parseRateRows(kalem.oranCizelgesi!, "TRY");
  if ("error" in satirlar) return hata(`Oran dönemleri: ${satirlar.error}`);
  const { pieces, gaps } = scheduleSegments(satirlar.rows, bas, bit);
  if (gaps.length > 0) {
    return hata(`Oran dönemlerinde ${gaps.map((g) => (g.from === g.to ? trDay(g.from) : `${trDay(g.from)} – ${trDay(g.to)}`)).join(", ")} için oran yazılmamış; faiz hesaplanmadı. Eksik dönemi ekleyin.`);
  }
  const yanitlar = await Promise.all(pieces.map((p) => tekOran(p.from, p.to, p.row.annualRatePercent)));
  const basarisiz = yanitlar.find((y) => !y.success || !y.data);
  if (basarisiz) return basarisiz;
  const veri = yanitlar.map((y) => y.data!);
  return {
    success: true,
    cached: false,
    data: {
      ...veri[veri.length - 1],
      estimatedInterest: Math.round(veri.reduce((t, v) => t + v.estimatedInterest * 100, 0)) / 100,
      days: veri.reduce((t, v) => t + v.days, 0),
      segments: veri.flatMap((v) => v.segments ?? []),
    },
  };
};

/** Ön izleme yanıtındaki dönemler; sunucu dönem bildirmediyse döküm gösterilmez. */
const onIzlemeDonemleri = (result: InterestPreviewResponse): InterestPeriodRow[] =>
  (result.data?.segments ?? []).map((d) => ({
    baslangic: d.startDate,
    bitis: d.endDate,
    gun: d.days,
    oranYuzde: d.annualRatePct,
    matrah: d.principal,
    tutar: d.interest,
    kaynak: d.rateSource ?? null,
  }));

/**
 * Taslak belgenin faiz seçimi: belge takip tarihinden SONRA işleyecek faizi ister, bu yüzden "Sonrası" alanı okunur
 * (ekrandaki Takip Sonrası Faiz ile aynı tür). Oran yalnız kullanıcının yazdığı sabit orandır; değişen oranı sunucu yazar.
 */
const taslakFaizBilgisi = (kalem: AlacakKalemi) => {
  const type = mapUiToApiInterestType((kalem.takipSonrasiFaiz || kalem.takipOncesiFaiz) as InterestTypeCode);
  return requiresFixedRate(type ?? "") ? { type, rate: kalem.faizOrani } : { type: type ?? "NO_INTEREST" };
};

/** "Öncesi" değişince, ondan ayrılmamış "Sonrası" da onu izler. Yazılmış oran, sabit oranlı bir seçim kaldıkça korunur. */
const faizSecimiUygula = (prev: AlacakKalemi, secim: { oncesi: string } | { sonrasi: string }): AlacakKalemi => {
  const takipOncesiFaiz = "oncesi" in secim ? secim.oncesi : prev.takipOncesiFaiz;
  const takipSonrasiFaiz = "sonrasi" in secim ? secim.sonrasi : prev.takipSonrasiFaiz === prev.takipOncesiFaiz ? takipOncesiFaiz : prev.takipSonrasiFaiz;
  return {
    ...prev,
    takipOncesiFaiz,
    takipSonrasiFaiz,
    faizOrani: isUserRateInterestType(takipOncesiFaiz) || isUserRateInterestType(takipSonrasiFaiz) ? prev.faizOrani : null,
    oranCizelgesi: isUserRateInterestType(takipOncesiFaiz) || isUserRateInterestType(takipSonrasiFaiz) ? prev.oranCizelgesi : undefined,
    faizsizGerekce: takipOncesiFaiz === "YOK" ? prev.faizsizGerekce : "",
  };
};

const islemisFaizEtiketi = (faizTuru: string): string =>
  faizTuru === "YASAL" ? "YASAL" : faizTuru.startsWith("TICARI") ? "TİCARİ" : INTEREST_TYPE_LABELS[faizTuru as InterestTypeCode];

const ASIL_ALACAK_ETIKETLERI: Record<string, string> = {
  CEK: "Çek alacağı", SENET: "Senet alacağı", KIRA: "Kira alacağı", FATURA: "Fatura alacağı", ILAM: "İlam alacağı",
};

/**
 * Taslak belgenin alacak kalemleri ve toplamları — Word, PDF ve XML için TEK kaynak. Satırlar ekrandaki hesap özetinden gelir;
 * icra masrafı tahmini takip talebinin alacağı değildir, yazılmaz. Asıl alacak olmayan kalem (işlemiş faiz, vekâlet ücreti)
 * kendi türüyle gider ki üzerine faiz istenmesin. Çek tazminatı satırı GÖNDERİLMEZ: sunucu `cekFormationPreview`'dan hesaplar.
 */
const taslakAlacagi = (kalem: AlacakKalemi, hesapOzeti: HesapOzetiSatir[]) => {
  const currency = kalem.currency || "TRY";
  // Sunucu kuruştan küçük basamağı reddeder; oranla bulunan satır (ör. komisyon) kuruşa yuvarlanır
  const tutar = (key: string) => Math.round((hesapOzeti.find((h) => h.key === key)?.tutar || 0) * 100) / 100;
  const asilAlacak = tutar("asil_alacak") || kalem.bakiyeTutar || 0;
  const asilMi = isPrincipalClaimKalemTuru(kalem.kalemTuru);
  const satirlar = [
    {
      type: asilMi ? "PRINCIPAL" : (mapClaimKalemTuruToDueType(kalem.kalemTuru) as string),
      // Boş açıklamayı sunucu kalem türünün adıyla doldurur
      description: ASIL_ALACAK_ETIKETLERI[kalem.kalemTuru] ?? (kalem.aciklama || (asilMi ? "Asıl Alacak" : "")),
      amount: asilAlacak,
      currency,
      dueDate: kalem.vadeTarihi,
    },
    { type: "INTEREST", description: `İşlemiş Faiz (${islemisFaizEtiketi(kalem.takipOncesiFaiz || "YOK")})`, amount: tutar("takip_oncesi_faiz"), currency, ...hesapOzeti.find((h) => h.key === "takip_oncesi_faiz")?.donem },
    { type: "COMMISSION", description: "Komisyon alacağı", amount: tutar("komisyon"), currency, dueDate: kalem.vadeTarihi },
  ];
  const claimItems = satirlar.filter((satir) => satir.amount > 0);
  const topla = (secim: (type: string) => boolean) =>
    Math.round(claimItems.filter((satir) => secim(satir.type)).reduce((toplam, satir) => toplam + satir.amount, 0) * 100) / 100;
  return {
    claimItems,
    totals: {
      principal: topla((type) => type === "PRINCIPAL"),
      interest: topla((type) => type === "INTEREST"),
      fees: topla((type) => type !== "PRINCIPAL" && type !== "INTEREST"),
      total: topla(() => true),
      currency,
    },
    // Tazminat girdisi belgedeki asıl alacak satırıyla AYNI tutardan (bayat hesap özetiyle tutarsızlık olmasın)
    asilAlacak,
  };
};

/**
 * Backend API'den masraf preview hesaplama (TEK KAYNAK)
 * 
 * API erişilemezse { success: false } döner - TAHMİN YAPILMAZ.
 */
const hesaplaMasrafFromBackend = async (
  principalAmount: number,
  // TAKİP TÜRÜ kodu (lookup `takipTuru.code`). KALEM TÜRÜ takip türü DEĞİLDİR: eskiden `kalem.kalemTuru` gidiyor, sunucuda
  // hiçbir masraf profiliyle eşleşmeyip sessiz "harç yok" (0) üretiyordu. Kod yoksa sunucu "hesaplanamadı" döner.
  takipTuruCode: string | undefined,
  debtorCount: number,
  // Kalemin ve dosyanın para birimi: sunucu tutarların para birimi kararını (`paraBirimiDurumu`) buna göre bildirir
  currency: string,
  caseCurrency: string,
  // Tarife günleri ve asıl alacak: harç takip gününün, vekâlet ücreti hesap gününün tarifesinden okunur
  tarife: { takipTarihi?: string; hesapTarihi?: string; asilAlacak: number }
): Promise<FeePreviewResponse> => {
  if (!principalAmount || principalAmount <= 0) {
    return { success: false, error: { code: 'INVALID_INPUT', message: 'Invalid principal amount' }, cached: false };
  }

  return feeEngineApi.preview({
    principalAmount,
    takipTuruCode,
    debtorCount,
    currency,
    caseCurrency,
    ...tarife,
  });
};

const formatCurrency = (amount: number, curr = "TRY") => {
  const symbol = CURRENCY_OPTIONS.find(c => c.value === curr)?.symbol || "₺";
  return `${amount.toLocaleString("tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${symbol}`;
};

// ============================================================================
// PARA BİRİMİ GÖSTERİMİ (sunucu kararına göre; hesap ve çevirme YOK)
// ============================================================================

/**
 * Hesap özeti satır anahtarı → sunucunun para birimi kararındaki alan adı (dosya hesap özetiyle aynı sözlük). Yalnız ad
 * eşlemesidir: bir tutarın hangi para biriminde ve geçerli olup olmadığına SUNUCU karar verir (`paraBirimiDurumu`).
 */
const OZET_SATIRI_ALANI: Record<string, string> = {
  asil_alacak: "asilAlacak",
  tazminat: "tazminat",
  tazminat_eksik: "tazminat",
  komisyon: "komisyon",
  takip_oncesi_faiz: "takipOncesiFaiz",
  takip_tutari: "takipTutari",
  basvurma_harci: "basvurmaHarci",
  vekalet_harci: "vekaletHarci",
  pesin_harc: "pesinHarc",
  dosya_gideri: "dosyaGideri",
  tebligat_gideri: "tebligatGideri",
  vekalet_pulu: "vekaletPulu",
  icra_masraflari: "icraMasraflari",
  pesin_harc_dahil_tahsil: "pesinHarcDahilTahsilHarci",
  pesin_harc_haric_tahsil: "pesinHarcHaricTahsilHarci",
  vekalet_ucreti: "vekaletUcreti",
  takip_sonrasi_faiz: "takipSonrasiFaiz",
  toplam_borc: "toplamBorc",
  son_borc: "sonBorc",
};

const ozetSatiriAlani = (key: string): string | undefined =>
  key.startsWith("tahsil_") ? "tahsilOranlari" : OZET_SATIRI_ALANI[key];

/** Kısıtlı durumda sunucunun karar vermediği satır: tutar güvenle etiketlenemez → gösterilmez (fail-closed). */
const GOSTERILEMEZ_ALAN: ParaBirimiAlani = { paraBirimi: null, durum: "GOSTERILEMEZ" };

/** Tutarı sunucunun bildirdiği para birimiyle yazar; listede olmayan kod "₺" sayılmaz, kodun kendisi yazılır. */
const formatBildirilenParaBirimi = (amount: number, curr: string) =>
  CURRENCY_OPTIONS.some(c => c.value === curr)
    ? formatCurrency(amount, curr)
    : `${amount.toLocaleString("tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${curr}`;

const createEmptyKalem = (kalemTuru: string, currency = "TRY"): AlacakKalemi => {
  const config = TAKIP_TIPI_CONFIG[kalemTuru] || TAKIP_TIPI_CONFIG.ASIL_ALACAK;
  // K3-L KP-11: varsayılan günler Türkiye takvimine göre (UTC günü değil)
  const today = turkeyToday();
  return {
    id: `kalem_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`,
    kalemTuru,
    toplamTutar: 0,
    bakiyeTutar: 0,
    currency,
    vadeTarihi: today,
    takipOncesiFaiz: config.faizTuru,
    takipSonrasiFaiz: config.faizTuru,
    faizOrani: null,
    faizsizGerekce: '',
    hesaplanmisFaiz: false,
    aciklama: "",
    cekBilgileri: kalemTuru === "CEK" ? {
      ibrazTarihi: "",
      ibrazDayanagi: "",
      duzenlemeYeri: "",
      cekSeriNo: "",
      hesapNo: "",
      bankaVeSube: "",
      cekiImzalayanlar: "",
    } : undefined,
  };
};


// ============================================================================
// MAIN COMPONENT
// ============================================================================
export function ProfessionalClaimItemForm({ 
  caseType: _caseType, 
  formCode: _formCode, 
  currency = "TRY", 
  takipTuruCode,
  documentSource,
  onItemsChange,
  initialItems,
  takipTarihi = turkeyToday(),
  borcluSayisi = 1,
  fileNumber = "",
  executionOffice,
  creditors = [],
  lawyers = [],
  debtors = [],
  mahiyetKodu,
  caseDebtors = [],
  hesapTarihi: hesapTarihiProp,
  onHesapTarihiChange,
  openingDeclarations,
}: Props) {
  
  const getDefaultKalemTuru = () => {
    // 1. Önce mahiyetKodu'na göre kontrol et (wizard'dan gelen değer)
    if (mahiyetKodu) {
      // Mahiyet kodunu kalem türüne çevir
      const mahiyetToKalem: Record<string, string> = {
        'CEK': 'CEK',
        'SENET': 'SENET',
        'FATURA': 'FATURA',
        'KIRA': 'KIRA',
        'KIRA_FARK': 'KIRA',
        'AIDAT': 'AIDAT',
        'NAFAKA': 'NAFAKA',
        'KREDI': 'KREDI',
        'KREDI_KARTI': 'KREDI',
        'BANKA': 'BANKA',
        'TAZMINAT': 'ILAM',
        'ICRA_INKAR': 'ILAM',
        'ISCILIK': 'ILAM',
        'TAHLIYE': 'KIRA',
        'IPOTEK': 'IPOTEK', // Artık kendi kalem türü var
        'REHIN': 'REHIN',   // Artık kendi kalem türü var
        'PARA': 'ASIL_ALACAK',
        'DIGER': 'ASIL_ALACAK',
      };
      const kalemTuru = mahiyetToKalem[mahiyetKodu];
      if (kalemTuru && TAKIP_TIPI_CONFIG[kalemTuru]) {
        return kalemTuru;
      }
    }
    
    // 2. Sonra takipTuruCode'a göre kontrol et
    if (takipTuruCode === "KAMBIYO_CEK") return "CEK";
    if (takipTuruCode === "KAMBIYO_SENET") return "SENET";
    if (takipTuruCode === "ILAMSIZ_KIRA" || takipTuruCode === "KIRA") return "KIRA";
    if (takipTuruCode === "ILAMSIZ_TAHLIYE") return "KIRA";
    if (takipTuruCode === "ILAMLI") return "ILAM";
    if (takipTuruCode === "NAFAKA") return "NAFAKA";
    if (takipTuruCode === "ILAMSIZ_FATURA") return "FATURA";
    if (takipTuruCode === "ILAMSIZ_GENEL") return "ASIL_ALACAK";
    if (takipTuruCode === "REHIN_TASINIR") return "REHIN";
    if (takipTuruCode === "REHIN_TASINMAZ") return "IPOTEK";
    if (takipTuruCode === "IFLAS_ADI") return "ASIL_ALACAK";
    if (takipTuruCode === "IFLAS_KAMBIYO") return "CEK"; // veya SENET - kullanıcı seçer
    
    // 3. Sonra documentSource'a göre kontrol et
    if (documentSource === "KAMBIYO") return "CEK";
    if (documentSource === "ILAM") return "ILAM";
    if (documentSource === "SOZLESME") return "ASIL_ALACAK";
    
    return "ASIL_ALACAK";
  };

  // PR-2a: düzenleme için dışarıdan verilen kalem (initialItems[0]) ile hidratlanır;
  // verilmezse eski davranış (boş yeni kalem). initialItems = onItemsChange'in verdiği kalem.
  const [kalem, setKalem] = useState<AlacakKalemi>(() =>
    initialItems?.[0]
      ? // K3-L KP-8: boş kalem, yüklenen kalemin KENDİ türüne göre kurulur. Taramadan incelenmek üzere yüklenen kayıt
        // faiz / çek alanlarını taşımaz; dosyanın varsayılan türünün alanları başka türdeki kaleme sızmasın (ör. çek
        // dosyasında fatura kaydına çek bilgisi ve çek faiz varsayılanı). Tam kalem (düzenleme) aynen korunur.
        ({ ...createEmptyKalem(initialItems[0].kalemTuru || getDefaultKalemTuru(), currency), ...withoutCopiedPresentmentDay(initialItems[0]) } as AlacakKalemi)
      : createEmptyKalem(getDefaultKalemTuru(), currency),
  );
  const ibrazId = useId();
  const ibrazSorunu = claimPresentmentProblem(kalem);
  const [hesapOzeti, setHesapOzeti] = useState<HesapOzetiSatir[]>([]);
  const [isCalculated, setIsCalculated] = useState(false);
  // Hesap özetinin para birimi bağlamı: sunucunun kararı ve özetin hangi kalem / dosya para birimiyle hesaplandığı.
  // Para birimi değişince eski hesap yeni simgeyle gösterilmez (yeni hesap gelene kadar özet gizlenir).
  const [ozetBaglami, setOzetBaglami] = useState<{
    paraBirimiDurumu: FeePreviewParaBirimiDurumu | null;
    kalemParaBirimi: string;
    dosyaParaBirimi: string;
    // Masraf önizlemesi alınamadıysa (takip türü yok / eşleşmedi, tarife yok / eksik, sunucuya ulaşılamadı) nedeni: ilgili
    // satırlar "hesaplanamadı", masrafa bağlı toplamlar "gösterilemez" yazılır; 0,00 gerçek sıfır gibi sunulmaz.
    masrafHesaplanamadi: { kod: string; mesaj: string } | null;
    /** Vekâlet ücretinin dayandığı tarife (sunucu metni). */
    vekaletUcretiDayanagi: { aciklama: string; odemeSuresindeTutar: number; tarife: { kaynak: string } } | null;
    /** Faiz oranı bulunamadı / okunamadı; `takipOncesi`: takip tutarı ve ona bağlı satırlar da bilinmiyor. */
    faizHesaplanamadi: { takipOncesi: boolean; mesaj: string } | null;
  } | null>(null);
  // K3-L KP-11: hesap tarihi sihirbaz tarafından verilirse o kullanılır (taslakta saklanır, yeniden açılışta korunur);
  // verilmezse yeni hesapta Türkiye takvimine göre bugün.
  const [localHesapTarihi, setLocalHesapTarihi] = useState<string>(() => hesapTarihiProp ?? turkeyToday());
  const hesapTarihi = hesapTarihiProp ?? localHesapTarihi;
  const setHesapTarihi = useCallback(
    (value: string) => {
      setLocalHesapTarihi(value);
      onHesapTarihiChange?.(value);
    },
    [onHesapTarihiChange],
  );

  // Faiz Dökümü Preview State
  const [faizDokumuVisible, setFaizDokumuVisible] = useState(false);
  const [faizSegmentleri, setFaizSegmentleri] = useState<{ takipOncesi: InterestPeriodRow[]; takipSonrasi: InterestPeriodRow[] }>({ takipOncesi: [], takipSonrasi: [] });

  // Zamanaşımı durumu
  const [limitationStatus, setLimitationStatus] = useState<LimitationStatus | null>(null);
  const [checkingLimitation, setCheckingLimitation] = useState(false);
  const [limitationInput, setLimitationInput] = useState<LimitationCheckInput | null>(null);
  const [limitationFailed, setLimitationFailed] = useState(false);
  const [limitationAttempt, setLimitationAttempt] = useState(0);

  // Faiz başlangıç tarihi seçimi (ilamsız takipler için)
  // "TAKIP" = Takip tarihi (varsayılan, güvenli), "VADE" = Vade tarihi (riskli ama mümkün)
  const [faizBaslangicTercih, setFaizBaslangicTercih] = useState<"TAKIP" | "VADE">("TAKIP");

  // ═══════════════════════════════════════════════════════════════════════════
  // FAİZ TÜRÜ BELİRLEME STATE'LERİ
  // ═══════════════════════════════════════════════════════════════════════════
  const faizTurleri = useInterestTypeCatalog();
  // Ticari iş mi? (kullanıcı override edebilir)
  const [isCommercial, setIsCommercial] = useState<boolean | null>(null);
  // Sözleşmede belirtilen akdi faiz oranı
  const [contractInterestRate, setContractInterestRate] = useState<number | null>(null);
  // Faiz türü belirleme sonucu
  const [interestTypeResult, setInterestTypeResult] = useState<InterestTypeResult | null>(null);

  // PR-i3: ilamYanAlacaklar state KALDIRILDI (nested yan-alacak emekli → standalone fer'i kalemler).

  // Düzenlemeye açılan kalemin faiz seçimi kullanıcınındır; kalem türü değişene kadar varsayılanla ezilmez
  const kayitliFaizTuru = useRef<string | null>(initialItems?.[0]?.takipOncesiFaiz ? kalem.kalemTuru : null);

  // S24: masraf, harç ve icra vekâlet ücreti büro tercihiyle faizsiz gelir; ilamdan doğan vekâlet ücretinde tercih kalkar
  const buroFaizsiz = officeNoInterestApplies(kalem.kalemTuru, kalem.acilisBeyani);

  // Kalem türü değiştiğinde faiz türünü yeniden hesapla
  useEffect(() => {
    const config = TAKIP_TIPI_CONFIG[kalem.kalemTuru];
    
    // Varsayılan ticari durumunu ayarla (kullanıcı henüz seçmediyse)
    if (isCommercial === null && config) {
      setIsCommercial(config.defaultCommercial ?? getDefaultCommercialStatus(kalem.kalemTuru));
    }
    
    // Faiz türünü hesapla
    const result = resolveInterestType({
      kalemTuru: kalem.kalemTuru,
      contractInterestRate,
      isCommercial,
      documentSource,
    });
    
    setInterestTypeResult(result);
    const buroTercihiKaldi = !buroFaizsiz && kalem.faizsizGerekce === OFFICE_NO_INTEREST_REASON;
    if (kayitliFaizTuru.current === kalem.kalemTuru && !buroTercihiKaldi) return;
    kayitliFaizTuru.current = null;
    if (buroFaizsiz) {
      setKalem(prev => ({ ...prev, takipOncesiFaiz: "YOK", takipSonrasiFaiz: "YOK", faizOrani: null, oranCizelgesi: undefined, faizsizGerekce: OFFICE_NO_INTEREST_REASON }));
      return;
    }
    
    // Faiz türünü kalem'e uygula (sadece değiştirilebilir ise veya ilk yüklemede)
    if (config?.canOverrideInterest !== false || kalem.takipOncesiFaiz === config?.faizTuru) {
      setKalem(prev => ({
        ...prev,
        takipOncesiFaiz: result.interestType,
        takipSonrasiFaiz: result.interestType,
        faizsizGerekce: prev.faizsizGerekce === OFFICE_NO_INTEREST_REASON ? "" : prev.faizsizGerekce,
      }));
    }
  }, [kalem.kalemTuru, buroFaizsiz, isCommercial, contractInterestRate, documentSource]);

  // takipTuruCode veya documentSource değiştiğinde kalem türünü güncelle

  // takipTuruCode veya documentSource değiştiğinde kalem türünü güncelle
  useEffect(() => {
    const yeniKalemTuru = getDefaultKalemTuru();
    if (kalem.kalemTuru !== yeniKalemTuru && kalem.bakiyeTutar === 0) {
      // Sadece henüz veri girilmemişse otomatik değiştir
      const config = TAKIP_TIPI_CONFIG[yeniKalemTuru] || TAKIP_TIPI_CONFIG.ASIL_ALACAK;
      setKalem(prev => ({
        ...prev,
        kalemTuru: yeniKalemTuru,
        takipOncesiFaiz: config.faizTuru,
        takipSonrasiFaiz: config.faizTuru,
        cekBilgileri: yeniKalemTuru === "CEK" ? {
          ibrazTarihi: "",
          ibrazDayanagi: "",
          duzenlemeYeri: "",
          cekSeriNo: "",
          hesapNo: "",
          bankaVeSube: "",
          cekiImzalayanlar: "",
        } : undefined,
        ilamBilgileri: yeniKalemTuru === "ILAM" ? {
          mahkemeAdi: "",
          esasNo: "",
          kararNo: "",
          ilamTarihi: "",
        } : undefined,
        faturaBilgileri: yeniKalemTuru === "FATURA" ? {
          faturaNo: "",
          faturaTarihi: "",
        } : undefined,
      }));
      setIsCalculated(false);
    }
  }, [takipTuruCode, documentSource]);

  const calcGenerationRef = useRef(0);
  const mountedRef = useRef(true);
  const previewCacheRef = useRef(new Map<string, Awaited<ReturnType<typeof api.previewCekFormation>>>());
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  // Zorunlu alan kontrolü
  const checkZorunluAlanlar = useCallback((): { valid: boolean; eksikAlanlar: string[] } => {
    const eksikAlanlar: string[] = [];
    if (!kalem.bakiyeTutar || kalem.bakiyeTutar <= 0) eksikAlanlar.push("Bakiye Tutar");
    if (!kalem.vadeTarihi) eksikAlanlar.push("Vade Tarihi");
    // Çek bilgileri artık zorunlu değil - hesap dökümü için sadece tutar yeterli
    // Çek bilgileri eksikse sadece uyarı gösterilecek, hesaplama engellenmiyor
    return { valid: eksikAlanlar.length === 0, eksikAlanlar };
  }, [kalem]);

  // Hesap özetini hesapla - ASYNC (Backend API kullanır)
  // Dosya açılışı bağlamı (sihirbaz): "Hesap Özeti" faiz hükmü sunucunun açılış kayıt / onay durumuyla hizalanır.
  const acilisBaglami = Boolean(openingDeclarations);
  const hesapla = useCallback(async () => {
    // Eski (sökülmüş editöre ya da yeni girdiye ait) hesap sonucu bildirilmez: aynı kalem listeye iki kez girmesin
    const generation = ++calcGenerationRef.current;
    console.log('[ProfessionalClaimItemForm] hesapla() başladı');
    const validation = checkZorunluAlanlar();
    console.log('[ProfessionalClaimItemForm] Zorunlu alan kontrolü:', validation);
    if (!validation.valid) {
      console.log('[ProfessionalClaimItemForm] Zorunlu alanlar eksik:', validation.eksikAlanlar);
      return;
    }

    const config = TAKIP_TIPI_CONFIG[kalem.kalemTuru] || TAKIP_TIPI_CONFIG.ASIL_ALACAK;
    const satirlar: HesapOzetiSatir[] = [];

    // 1. Asıl Alacak
    satirlar.push({ key: "asil_alacak", label: config.label, tutar: kalem.bakiyeTutar });

    // 2. İlamlı Takip Yan Alacakları — PR-i3: nested EMEKLİ; yan-alacaklar artık AYRI fer'i kalemdir
    // (listede ayrı satır). ILAM kalem toplamı yalnız asıl alacaktır (dosya toplamı = liste toplamı).
    const yanAlacakToplam = 0;

    // 3. Çek Tazminatı
    // K3-L Faz 2b: tazminat İSTEMCİDE hesaplanmaz (kör "tutar × %10" yok). Tutar sunucudan TASLAK olarak gelir;
    // karşılıksız işareti/tarihi ya da borçlu rolleri eksikse tutar üretilmez. Kesin kalem yalnız K3 onayıyla oluşur.
    let tazminat = 0;
    let cekTazminatOnizleme: AlacakKalemi["cekTazminatOnizleme"] = null;
    if (config.tazminatOrani > 0) {
      try {
        // Aynı girdi için tekrar istek yok (önizleme saf hesaptır; hesap döngüsünde istek akışı olmasın)
        const previewRequest = buildCekPreviewRequest(kalem, caseDebtors);
        const previewKey = JSON.stringify(previewRequest);
        const cached = previewCacheRef.current.get(previewKey);
        const preview = cached ?? (await api.previewCekFormation(previewRequest));
        if (!cached) previewCacheRef.current.set(previewKey, preview);
        cekTazminatOnizleme = {
          durum: preview.durum,
          previewHash: preview.previewHash,
          tutar: preview.tazminat?.tutar ?? null,
          aciklama: preview.aciklama,
        };
        if (preview.durum === "HESAPLANDI" && preview.tazminat) {
          tazminat = preview.tazminat.tutar;
          satirlar.push({
            key: "tazminat",
            label: `Karşılıksız Çek Tazminatı (%10) — ${CHECK_PENALTY_DRAFT_NOTICE} (takip tutarına dahil değil)`,
            tutar: tazminat,
            color: "amber",
          });
        } else {
          satirlar.push({ key: "tazminat_eksik", label: `Çek Tazminatı — ${preview.aciklama}`, tutar: 0, color: "red" });
        }
      } catch {
        satirlar.push({ key: "tazminat_eksik", label: "Çek Tazminatı — hesaplanamadı (sunucuya ulaşılamadı)", tutar: 0, color: "red" });
      }
    }

    // 4. Komisyon
    // S25: yalnız istenirse; oran üst sınırdır, kendiliğinden talep edilmez
    const komisyon = config.komisyonOrani > 0 ? requestedInstrumentCommission(kalem) : 0;
    if (komisyon > 0) {
      satirlar.push({ key: "komisyon", label: "Komisyon", tutar: komisyon });
    }

    // 5. Takip Öncesi Faiz - BACKEND API KULLANIMI
    const isIlamsizTakip = ["FATURA", "ASIL_ALACAK", "KIRA"].includes(kalem.kalemTuru);
    let takipOncesiFaiz = 0;
    const donemler: { takipOncesi: InterestPeriodRow[]; takipSonrasi: InterestPeriodRow[] } = { takipOncesi: [], takipSonrasi: [] };
    let takipOncesiUnavailable = false;
    let faizHatasi: string | undefined;
    
    // Açılış bağlamında faiz hükmü sunucunun kayıt / onay durumuyla hizalıdır: onay bekleyen ya da faiz durumu
    // belirlenmemiş (yan kalem) faiz HESABA KATILMAZ ve önizleme ucu çağrılmaz. Açılış dışındaki kullanımda değişmez.
    const faizHukmu: OpeningInterestDisposition = acilisBaglami
      ? openingInterestDisposition(kalem, isPrincipalClaimKalemTuru)
      : "HESAPLANIR";
    const faizKapsamDisi = faizHukmu === "HESAPLANIR" ? null : OPENING_INTEREST_DISPOSITION_NOTES[faizHukmu];

    // S41: çekte dayanaklı ibraz günü yoksa faiz vadeden başlatılmaz; hesap durur ve nedeni yazılır
    let takipOncesiDonem: HesapOzetiSatir["donem"];
    const ibrazBekliyor = kalem.kalemTuru === "CEK" && !documentedPresentmentDay(kalem.cekBilgileri);
    if (isIlamsizTakip && faizBaslangicTercih === "TAKIP") {
      // Takip tarihinden başlat - takip öncesi faiz yok
      takipOncesiFaiz = 0;
    } else if (kalem.takipOncesiFaiz !== "YOK" && !faizKapsamDisi && ibrazBekliyor) {
      takipOncesiUnavailable = true;
      faizHatasi = PRESENTMENT_MISSING_NOTE;
    } else if (kalem.takipOncesiFaiz !== "YOK" && !faizKapsamDisi) {
      // Backend API'den faiz hesapla
      const faizBaslangic = documentedPresentmentDay(kalem.kalemTuru === "CEK" ? kalem.cekBilgileri : null) ?? claimInterestStart(kalem) ?? kalem.vadeTarihi;
      
      const result = await onIzlemeFaizi(kalem, kalem.takipOncesiFaiz, faizBaslangic, takipTarihi);
      
      if (result.success && result.data) {
        takipOncesiFaiz = result.data.estimatedInterest;
        if (faizBaslangic && takipTarihi) takipOncesiDonem = { interestStartDate: faizBaslangic, interestEndDate: takipTarihi };
        donemler.takipOncesi = onIzlemeDonemleri(result);
      } else {
        // API erişilemez - UNAVAILABLE state
        takipOncesiUnavailable = true;
        faizHatasi = result.error?.message;
        console.warn('[hesapla] Takip öncesi faiz hesaplanamadı - API erişilemez');
      }
    }
    
    if (faizKapsamDisi && kalem.takipOncesiFaiz !== "YOK" && !(isIlamsizTakip && faizBaslangicTercih === "TAKIP")) {
      satirlar.push({ key: "takip_oncesi_faiz", label: "Takip Öncesi Faiz", tutar: 0, kapsamDisi: faizKapsamDisi });
    } else if (takipOncesiUnavailable) {
      satirlar.push({ key: "takip_oncesi_faiz", label: "Takip Öncesi Faiz (Hesaplanamadı)", tutar: 0, color: "red", hesaplanamadi: true });
    } else if (takipOncesiFaiz > 0) {
      satirlar.push({ key: "takip_oncesi_faiz", label: "Takip Öncesi Faiz", tutar: takipOncesiFaiz, donem: takipOncesiDonem });
    }

    // 6. Takip Tutarı (asıl alacak + yan alacaklar + komisyon + faiz). K3-L Faz 2b: taslak çek tazminatı DAHİL DEĞİL —
    // onaylanmamış tutar gönderime hazır toplamlara (takip tutarı, masraf matrahı, son borç, XML toplamı) girmez; yalnız
    // yukarıdaki TASLAK satırında görünür. Kesin kalem K3 onayıyla oluşunca dosya hesabına girer.
    const takipTutari = kalem.bakiyeTutar + yanAlacakToplam + komisyon + takipOncesiFaiz;
    satirlar.push({ key: "takip_tutari", label: "Takip Tutarı", tutar: takipTutari, bold: true, color: "blue", ...(takipOncesiUnavailable ? { hesaplanamadi: true } : {}) });

    // 7. İcra Masrafları - BACKEND API KULLANIMI
    let icraMasraflari = 0;
    let masrafUnavailable = false;
    
    const masrafResult = await hesaplaMasrafFromBackend(
      takipTutari,
      takipTuruCode,
      borcluSayisi,
      kalem.currency,
      currency,
      { takipTarihi: takipTarihi || undefined, hesapTarihi: hesapTarihi || undefined, asilAlacak: kalem.bakiyeTutar }
    );
    
    if (masrafResult.success && masrafResult.data) {
      const m = masrafResult.data;
      satirlar.push({ key: "basvurma_harci", label: "Başvurma Harcı", tutar: m.breakdown.basvurmaHarci });
      satirlar.push({ key: "vekalet_harci", label: "Vekalet Harcı", tutar: m.breakdown.vekaletHarci });
      satirlar.push({ key: "pesin_harc", label: "Peşin Harç", tutar: m.breakdown.pesinHarc });
      satirlar.push({ key: "dosya_gideri", label: "Dosya Gideri", tutar: m.breakdown.dosyaGideri });
      satirlar.push({ key: "tebligat_gideri", label: `Tebligat Gideri (${borcluSayisi} borçlu)`, tutar: m.breakdown.tebligatGideri });
      satirlar.push({ key: "vekalet_pulu", label: "Vekalet Pulu", tutar: m.breakdown.vekaletPulu });
      icraMasraflari = m.estimatedFees;
      satirlar.push({ key: "icra_masraflari", label: "İcra Masrafları", tutar: icraMasraflari, bold: true });
    } else {
      // API erişilemez - fallback değerler (sadece development'ta)
      masrafUnavailable = true;
      console.warn('[hesapla] Masraf hesaplanamadı:', masrafResult.error?.code ?? 'bilinmiyor');
      satirlar.push({ key: "icra_masraflari", label: "İcra Masrafları (Hesaplanamadı)", tutar: 0, color: "red", hesaplanamadi: true });
    }

    // 9. Tahsil Harçları
    const tahsilHarci = masrafResult.success ? masrafResult.data?.tahsilHarci : undefined;
    const pesinHarcDahilTahsilHarci = tahsilHarci?.tutar ?? 0;
    const pesinHarcHaricTahsilHarci = tahsilHarci?.pesinHarcDusulmus ?? 0;
    satirlar.push({ key: "pesin_harc_dahil_tahsil", label: "Peşin Harç Dahil Tahsil Harcı", tutar: pesinHarcDahilTahsilHarci, ...(masrafUnavailable ? { hesaplanamadi: true } : {}) });
    satirlar.push({ key: "pesin_harc_haric_tahsil", label: "Peşin Harç Hariç Tahsil Harcı", tutar: pesinHarcHaricTahsilHarci, ...(masrafUnavailable ? { hesaplanamadi: true } : {}) });

    // 10. Vekalet Ücreti - BACKEND API KULLANIMI
    // Masraf hesaplanamasa da vekâlet ücreti hesaplanabilir (ayrı tarife); toplamlar eksik kalemle TAM gösterilmez.
    const ucretSonucu = masrafResult.success ? masrafResult.data : masrafResult.partial;
    const vekaletUcretiBilinmiyor = !Number.isFinite(ucretSonucu?.estimatedAttorneyFee ?? NaN);
    const vekaletUcreti = vekaletUcretiBilinmiyor ? 0 : Number(ucretSonucu?.estimatedAttorneyFee);
    if (!vekaletUcretiBilinmiyor) {
      satirlar.push({ key: "vekalet_ucreti", label: "Vekalet Ücreti", tutar: vekaletUcreti, bold: true });
    } else {
      satirlar.push({ key: "vekalet_ucreti", label: "Vekalet Ücreti (Hesaplanamadı)", tutar: 0, color: "red", bold: true, hesaplanamadi: true });
    }

    // 11. Takip Sonrası Faiz - BACKEND API KULLANIMI
    let takipSonrasiFaiz = 0;
    let takipSonrasiUnavailable = false;
    
    if (kalem.takipSonrasiFaiz !== "YOK" && !faizKapsamDisi && ibrazBekliyor) {
      takipSonrasiUnavailable = true;
      faizHatasi ??= PRESENTMENT_MISSING_NOTE;
    } else if (kalem.takipSonrasiFaiz !== "YOK" && !faizKapsamDisi) {
      const result = await onIzlemeFaizi(kalem, kalem.takipSonrasiFaiz, takipTarihi, hesapTarihi);
      
      if (result.success && result.data) {
        takipSonrasiFaiz = result.data.estimatedInterest;
        donemler.takipSonrasi = onIzlemeDonemleri(result);
      } else {
        takipSonrasiUnavailable = true;
        faizHatasi ??= result.error?.message;
        console.warn('[hesapla] Takip sonrası faiz hesaplanamadı - API erişilemez');
      }
    }
    
    if (faizKapsamDisi && kalem.takipSonrasiFaiz !== "YOK") {
      satirlar.push({ key: "takip_sonrasi_faiz", label: "Takip Sonrası Faiz", tutar: 0, bold: true, kapsamDisi: faizKapsamDisi });
    } else if (takipSonrasiUnavailable) {
      satirlar.push({ key: "takip_sonrasi_faiz", label: "Takip Sonrası Faiz (Hesaplanamadı)", tutar: 0, color: "red", bold: true, hesaplanamadi: true });
    } else {
      satirlar.push({ key: "takip_sonrasi_faiz", label: "Takip Sonrası Faiz", tutar: takipSonrasiFaiz, bold: true });
    }
    
    // 12. Toplam Borç
    const toplamBorc = takipTutari + icraMasraflari + vekaletUcreti + takipSonrasiFaiz;
    satirlar.push({ key: "toplam_borc", label: "Toplam Borç Tutarı", tutar: toplamBorc, bold: true, color: "blue", ...(masrafUnavailable || vekaletUcretiBilinmiyor || takipOncesiUnavailable || takipSonrasiUnavailable ? { hesaplanamadi: true } : {}) });

    // 13. Son Borç
    const sonBorc = toplamBorc + pesinHarcHaricTahsilHarci;
    satirlar.push({ key: "son_borc", label: "Son Borç Tutarı", tutar: sonBorc, bold: true, color: "green", ...(masrafUnavailable || vekaletUcretiBilinmiyor || takipOncesiUnavailable || takipSonrasiUnavailable ? { hesaplanamadi: true } : {}) });

    // 14. Tahsil Oranları
    // Harcın matrahı takip tutarıdır; masraf, vekâlet ücreti ve takipten sonra işleyen faiz girmez (492 s. Kanun m.20)
    const tahsilOranlari = [
      { oran: 0, label: "0" },
      { oran: 0.0227, label: "2,27" },
      { oran: 0.0455, label: "4,55" },
      { oran: 0.0910, label: "9,10" },
      { oran: 0.1138, label: "11,38" },
    ];
    tahsilOranlari.forEach((t, index) => {
      const borcTutari = toplamBorc + takipTutari * t.oran;
      satirlar.push({ key: `tahsil_${index}`, label: `${t.label}`, tutar: borcTutari, color: "gray", ...(masrafUnavailable || vekaletUcretiBilinmiyor || takipOncesiUnavailable || takipSonrasiUnavailable ? { hesaplanamadi: true } : {}) });
    });

    // Yeni girdiyle geçersizleşmiş (ya da sökülmüş editöre ait) hesap ekrana da yazılmaz: geç dönen eski hesap, yeni
    // hesabın satırlarını ve para birimi bağlamını ezemez.
    if (!mountedRef.current || generation !== calcGenerationRef.current) return;

    setHesapOzeti(satirlar);
    setFaizSegmentleri(donemler);
    // Satırlarla AYNI hesabın para birimi bağlamı (sunucu kararı; masraf önizlemesi alınamadıysa karar yok)
    setOzetBaglami({
      paraBirimiDurumu: (masrafResult.success && masrafResult.data?.paraBirimiDurumu) || null,
      kalemParaBirimi: kalem.currency,
      dosyaParaBirimi: currency,
      masrafHesaplanamadi: masrafUnavailable
        ? {
            kod: masrafResult.error?.code ?? 'SERVICE_UNAVAILABLE',
            mesaj: masrafResult.error?.message || 'Masraflar hesaplanamadı.',
          }
        : vekaletUcretiBilinmiyor
        ? { kod: 'ATTORNEY_FEE_UNAVAILABLE', mesaj: (ucretSonucu?.attorneyFee && !ucretSonucu.attorneyFee.hesaplandi && ucretSonucu.attorneyFee.neden) || 'Vekâlet ücreti hesaplanamadı.' }
        : null,
      vekaletUcretiDayanagi: ucretSonucu?.attorneyFee?.hesaplandi ? ucretSonucu.attorneyFee : null,
      faizHesaplanamadi: takipOncesiUnavailable || takipSonrasiUnavailable
        ? { takipOncesi: takipOncesiUnavailable, mesaj: faizHatasi || 'Faiz hesaplanamadı.' }
        : null,
    });
    setIsCalculated(true);

    if (onItemsChange) {
      // PR-i3: ilamYanAlacaklar artık emit EDİLMEZ (nested emekli; standalone fer'i kalemler).
      onItemsChange([{ ...kalem, hesapOzeti: satirlar, cekTazminatOnizleme }]);
    }
  }, [kalem, currency, takipTuruCode, takipTarihi, hesapTarihi, borcluSayisi, checkZorunluAlanlar, onItemsChange, faizBaslangicTercih, caseDebtors, acilisBaglami]);

  // OTOMATİK HESAPLAMA - değişiklik olduğunda 500ms sonra hesapla
  useEffect(() => {
    console.log('[ProfessionalClaimItemForm] Otomatik hesaplama tetiklendi:', {
      bakiyeTutar: kalem.bakiyeTutar,
      vadeTarihi: kalem.vadeTarihi,
      kalemTuru: kalem.kalemTuru,
      cekSeriNo: kalem.cekBilgileri?.cekSeriNo,
      bankaVeSube: kalem.cekBilgileri?.bankaVeSube,
    });
    
    if (!kalem.bakiyeTutar || kalem.bakiyeTutar <= 0) {
      console.log('[ProfessionalClaimItemForm] bakiyeTutar eksik veya 0, hesaplama yapılmıyor');
      return;
    }
    
    const timer = setTimeout(() => {
      console.log('[ProfessionalClaimItemForm] hesapla() çağrılıyor...');
      hesapla();
    }, 500);
    
    return () => clearTimeout(timer);
  }, [kalem.bakiyeTutar, kalem.kambiyoKomisyonu, kalem.nafakaFaizBaslangici, kalem.vadeTarihi, kalem.takipOncesiFaiz, kalem.takipSonrasiFaiz, kalem.kalemTuru, hesapTarihi, kalem.cekBilgileri?.cekSeriNo, kalem.cekBilgileri?.bankaVeSube, kalem.cekBilgileri?.ibrazTarihi, kalem.cekBilgileri?.ibrazDayanagi, kalem.cekBilgileri?.karsiliksiz, kalem.cekBilgileri?.karsiliksizTarihi, kalem.oranCizelgesi, faizBaslangicTercih, hesapla]);

  // ZAMANAŞIMI KONTROLÜ - vade tarihi değiştiğinde kontrol et. Sonuç gelene kadar kalem denetlenmemiş sayılır.
  useEffect(() => {
    const input = limitationCheckInputOf(kalem);
    setLimitationFailed(false);
    if (!input) {
      setLimitationStatus(null);
      setCheckingLimitation(false);
      return;
    }
    const key = limitationKeyOf(input);
    let current = true; // tarih / tür değişince önceki isteğin yanıtı yazılmaz

    const checkLimitation = async () => {
      setCheckingLimitation(true);
      try {
        const response = await api.post<{ status?: LimitationStatus }>('/limitation-engine/check', input);
        if (!current) return;
        const status = response.data?.status;
        if (!status) throw new Error('Zamanaşımı denetiminin yanıtında sonuç yok');
        setLimitationStatus(status);
        setLimitationInput(input);
        const warns = status.level !== "GREEN";
        setKalem(prev => {
          const kept = warns ? prev.limitationWarning?.key === key : !prev.limitationWarning;
          if (kept && prev.limitationCheckedKey === key) return prev;
          return { ...prev, limitationCheckedKey: key, limitationWarning: warns ? (kept ? prev.limitationWarning : { id: newLimitationWarningId(), key }) : undefined };
        });
      } catch (error) {
        if (!current) return;
        console.error('[Zamanaşımı] Kontrol hatası:', error);
        setLimitationStatus(null);
        setLimitationFailed(true);
      } finally {
        if (current) setCheckingLimitation(false);
      }
    };

    // 300ms debounce
    const timer = setTimeout(checkLimitation, 300);
    return () => {
      current = false;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- yalnız tarih / tür değişince ya da yeniden denenince denetlenir
  }, [kalem.vadeTarihi, kalem.kalemTuru, limitationAttempt]);

  // Kalem türü değiştiğinde
  const handleKalemTuruChange = (yeniTur: string) => {
    const config = TAKIP_TIPI_CONFIG[yeniTur] || TAKIP_TIPI_CONFIG.ASIL_ALACAK;
    setKalem(prev => ({
      ...prev,
      kalemTuru: yeniTur,
      takipOncesiFaiz: config.faizTuru,
      takipSonrasiFaiz: config.faizTuru,
      cekBilgileri: yeniTur === "CEK" ? {
        ibrazTarihi: "",
        ibrazDayanagi: "",
        duzenlemeYeri: "",
        cekSeriNo: "",
        hesapNo: "",
        bankaVeSube: "",
        cekiImzalayanlar: "",
      } : undefined,
    }));
    setIsCalculated(false);
  };

  // Para birimi bağlamı (sunucu kararı; istemci hesabı ve çevirme YOK): kalem dövizli ya da dosyayla uyuşmuyorsa TL tarifesi
  // oranlı kalemler "hesaplanamadı", farklı para birimlerini toplayan satırlar "gösterilemez" yazılır; bilinen tutarlar kendi
  // para birimiyle kalır. Karar yoksa (TL kalem ya da kararı göndermeyen sunucu) gösterim aynen sürer.
  const ozetGosterilir =
    isCalculated && ozetBaglami?.kalemParaBirimi === kalem.currency && ozetBaglami?.dosyaParaBirimi === currency;
  const paraBirimiDurumu = ozetBaglami?.paraBirimiDurumu ?? null;
  const paraBirimiKisitli = paraBirimiDurumu ? !paraBirimiDurumu.toplamGosterilebilir : false;
  const satirAlani = (key: string): ParaBirimiAlani | undefined =>
    paraBirimiKisitli ? paraBirimiDurumu?.alanlar?.[ozetSatiriAlani(key) ?? ""] ?? GOSTERILEMEZ_ALAN : undefined;
  // Masraf önizlemesi alınamadı (takip türü yok / eşleşmedi, tarife yok / eksik, sunucuya ulaşılamadı): masrafın kendisi ve masrafa
  // bağlı tahsil harcı "hesaplanamadı", eksik kalemle toplanmış TOPLAM / SON BORÇ ve oran tablosu "gösterilemez" yazılır.
  const masrafHesaplanamadi = ozetBaglami?.masrafHesaplanamadi ?? null;
  // Faiz oranı bulunamadı ya da okunamadı: faiz satırı, takip öncesi faizi matrah alan harç / ücret ve faizi içeren toplamlar yazılmaz.
  const faizHesaplanamadi = ozetBaglami?.faizHesaplanamadi ?? null;
  const FAIZ_MATRAHLI = ["pesin_harc", "icra_masraflari", "pesin_harc_dahil_tahsil", "pesin_harc_haric_tahsil", "vekalet_ucreti"];
  const masrafaBagliHesaplanamadi = (satir: HesapOzetiSatir): boolean =>
    (faizHesaplanamadi !== null && ["takip_oncesi_faiz", "takip_sonrasi_faiz"].includes(satir.key) && satir.hesaplanamadi === true) ||
    (faizHesaplanamadi?.takipOncesi === true && FAIZ_MATRAHLI.includes(satir.key)) ||
    // Yalnız işaretli satır: masraf hesaplanamasa da `partial` vekâlet ücreti, vekâlet ücreti hesaplanamasa da masraf yazılır
    (masrafHesaplanamadi !== null &&
      ["icra_masraflari", "pesin_harc_dahil_tahsil", "pesin_harc_haric_tahsil", "vekalet_ucreti"].includes(satir.key) && satir.hesaplanamadi === true);
  const masrafaBagliToplam = (key: string): boolean =>
    ((masrafHesaplanamadi !== null || faizHesaplanamadi !== null) && (key === "toplam_borc" || key === "son_borc" || key.startsWith("tahsil_"))) ||
    (faizHesaplanamadi?.takipOncesi === true && key === "takip_tutari");
  const satirTutari = (satir: HesapOzetiSatir): string => {
    if (satir.kapsamDisi) return satir.kapsamDisi;
    if (masrafaBagliHesaplanamadi(satir)) return "hesaplanamadı";
    if (masrafaBagliToplam(satir.key)) return "gösterilemez";
    const alan = satirAlani(satir.key);
    if (!alan) return formatCurrency(satir.tutar, kalem.currency);
    if (alan.durum === "HESAPLANAMADI") return "hesaplanamadı";
    if (alan.durum !== "GECERLI" || !alan.paraBirimi) return "gösterilemez";
    return formatBildirilenParaBirimi(satir.tutar, alan.paraBirimi);
  };
  // Taslak Takip Talebi PDF / XML düğmeleri masraf ve SON BORÇ'u satırlardan alır; masraf hesaplanamadıysa eksik kalem 0 sayılıp
  // toplam basılmaz (owner kararı 12: "eksik bilgi sıfır sayılmasın"): düğmeler pasif ve neden görünür.
  // Taslak belge tek oran taşır; oran dönemden döneme değişiyorsa tek oran yazılmaz
  const cizelgeliTaslak = cizelgeKullanilir(kalem, kalem.takipSonrasiFaiz || kalem.takipOncesiFaiz);
  const taslakBelgeEngelli = masrafHesaplanamadi !== null || faizHesaplanamadi !== null || cizelgeliTaslak;
  // Word yalnız takip tutarını kullanır: takip öncesi faiz bilinmiyorsa o da üretilmez
  const taslakWordEngelli = faizHesaplanamadi?.takipOncesi === true || cizelgeliTaslak;
  const sunucununYazacagiTaraflar = (creditors || []).filter(identityWrittenByServer).map((p) => p.name || 'adsız taraf');
  // Soru 33 (A): tam numara için önce dosya seçilir. Seçim yalnız o müvekkillerin dosyalarından biriyse belgeye gider.
  const kimlikMuvekkilleri = [...new Set((creditors || []).filter(identityWrittenByServer).map((p) => p.clientId!))];
  const [secilenKimlikDosyasi, setSecilenKimlikDosyasi] = useState('');
  const [gecerliKimlikDosyalari, setGecerliKimlikDosyalari] = useState<readonly string[]>([]);
  const kimlikDosyasi = gecerliKimlikDosyalari.includes(secilenKimlikDosyasi) ? secilenKimlikDosyasi : '';
  const maskeliKimlikliTaraflar = [...(creditors || []).filter((p) => !identityWrittenByServer(p)), ...(debtors || [])]
    .filter(hasMaskedIdentity).map((p) => p.name || 'adsız taraf');
  const adresiAcilistaGelecekler = (debtors || []).filter((d) => d.addressNotice && !d.address).map((d) => d.name || 'adsız borçlu');
  const adressizBorclular = (debtors || []).filter((d) => !d.address && !d.addressNotice && !d.noUsableAddress).map((d) => d.name || 'adsız borçlu');
  const kullanilamayanAdresliler = (debtors || []).filter((d) => d.noUsableAddress).map((d) => d.name || 'adsız borçlu');
  const TASLAK_BELGE_ENGEL_MESAJI = cizelgeliTaslak
    ? "Oran dönemden döneme değişiyor; taslak belge tek oran yazar. Belgeyi dosya açılıp oran çizelgesi onaylandıktan sonra üretin."
    : faizHesaplanamadi
    ? `Faiz hesaplanamadığı için taslak belge (${taslakWordEngelli ? "Word / PDF / XML" : "PDF / XML"}) üretilemez.`
    : "Masraf hesaplanamadığı için taslak belge (PDF / XML) üretilemez.";
  const tahsilOranlariGecerli = (!paraBirimiKisitli || satirAlani("tahsil_0")?.durum === "GECERLI") && !masrafHesaplanamadi && !faizHesaplanamadi;
  // Tutar yerine "gösterilemez" / "hesaplanamadı" yazılan toplam satırı vurgulu tutar biçimiyle (büyük, renkli) basılmaz
  const toplamSinifi = (key: string, vurgulu: string): string =>
    masrafaBagliToplam(key) || (paraBirimiKisitli && satirAlani(key)?.durum !== "GECERLI") ? "font-medium text-gray-500" : vurgulu;

  /** Taslak takip talebinin gövdesi: üç biçim aynı veriyi gönderir. Tek fark, XML'in adres alanına açıklama yazılmamasıdır. */
  const taslakBelgeGovdesi = (adresNotuYaz: boolean) => {
    const taraf = (p: any) => {
      const isCompany = isCorporateParty(p.type);
      return {
        type: isCompany ? "COMPANY" : "INDIVIDUAL",
        name: isCompany
          ? (p.companyName || p.name || p.displayName || "")
          : (`${p.firstName || ""} ${p.lastName || ""}`.trim() || p.name || ""),
        // Şahıs için TC, Kurum için VKN
        ...draftPartyIdentity(p),
        address: p.address || "",
        city: p.city || "",
        district: p.district || "",
      };
    };
    const { claimItems, totals, asilAlacak } = taslakAlacagi(kalem, hesapOzeti);
    return {
      fileNumber: fileNumber || "",
      filingDate: takipTarihi,
      executionOffice: executionOffice || { name: "", city: "" },
      ...(kimlikDosyasi ? { identityCaseId: kimlikDosyasi } : {}),
      creditors: (creditors || []).map(taraf),
      lawyers: (lawyers || []).map((l: any) => ({
        name: l.name || `${l.firstName || ""} ${l.lastName || ""}`.trim(),
        barNumber: l.barNumber || l.baroSicilNo || "",
        barCity: l.barCity || l.baroIl || "",
        address: l.address || "",
        phone: l.phone || "",
        fax: l.fax || "",
        bankName: l.bankName || "",
        branchName: l.branchName || "",
        iban: l.iban || "",
      })),
      debtors: (debtors || []).map((d: any) => ({
        ...taraf(d),
        address: d.address || (adresNotuYaz ? d.addressNotice : "") || "",
        role: d.role || "Borçlu",
      })),
      claimItems,
      totals,
      interestInfo: taslakFaizBilgisi(kalem),
      caseType: _caseType,
      subCategory: kalem.kalemTuru || "GENEL",
      executionPath: "HACIZ",
      ...(kalem.kalemTuru === "CEK" ? { cekFormationPreview: buildCekPreviewRequest({ ...kalem, bakiyeTutar: asilAlacak }, caseDebtors) } : {}),
    };
  };

  const taslakBelgeIndir = async (bicim: "Word" | "PDF" | "XML") => {
    // Takip formu seçilmeden taslak belge üretilmez (önceden sessizce 'ILAMSIZ' gönderiliyordu)
    if (!_caseType) {
      alert(CASE_FORM_SELECTION_REQUIRED_FOR_DOCUMENT_MESSAGE);
      return;
    }
    try {
      // Ortak kimlik doğrulama: "Beni hatırla" açık (localStorage) ve kapalı (sessionStorage) oturum
      if (!api.getToken()) {
        alert("Oturum süresi dolmuş. Lütfen tekrar giriş yapın.");
        return;
      }
      const govde = taslakBelgeGovdesi(bicim !== "XML");
      const [blob, uzanti] =
        bicim === "Word" ? [await api.downloadTakipTalebiWord(govde), "docx"]
        : bicim === "PDF" ? [await api.downloadTakipTalebiPdf(govde), "pdf"]
        : [await api.downloadTakipTalebiXml(govde), "xml"];
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `takip-talebi-${fileNumber || "belge"}.${uzanti}`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err: any) {
      console.error(`${bicim} indirme hatası:`, err);
      alert(`${bicim} dosyası oluşturulamadı: ${err.message}`);
    }
  };


  // ============================================================================
  // RENDER
  // ============================================================================
  return (
    // Dar ekranda paneller alt alta: sihirbaz adımı yatay kaydırmaz, yan yana kalırlarsa sağ taraf kesilir.
    <div className="min-h-[550px] flex flex-col lg:flex-row gap-2">
      {/* SOL PANEL - Alacak Kalemi Formu */}
      <div className="min-w-0 lg:flex-1 space-y-1.5">
        {/* Alacak Bilgileri */}
        <div className="border rounded p-2 bg-white">
          <h3 className="font-medium text-xs mb-1.5 flex items-center gap-1">
            <FileText className="h-3 w-3 text-blue-600" />
            Alacak Bilgileri
          </h3>
          
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-1.5">
            <div>
              <label className="block text-[10px] text-gray-500 mb-0.5">Borcun Sebebi</label>
              <select
                value={kalem.kalemTuru}
                onChange={(e) => handleKalemTuruChange(e.target.value)}
                className="w-full border rounded px-1.5 py-0.5 text-xs bg-yellow-50"
              >
                <optgroup label="Kambiyo Senetleri">
                  <option value="CEK">Çek</option>
                  <option value="SENET">Senet / Bono</option>
                </optgroup>
                <optgroup label="İlamsız Alacaklar">
                  <option value="FATURA">Fatura Alacağı</option>
                  <option value="KIRA">Kira Alacağı</option>
                  <option value="AIDAT">Aidat / Site Gideri</option>
                  <option value="ASIL_ALACAK">Genel Alacak</option>
                </optgroup>
                <optgroup label="Banka / Kredi">
                  <option value="KREDI">Kredi Alacağı</option>
                  <option value="BANKA">Banka Alacağı (İİK 68)</option>
                </optgroup>
                <optgroup label="Rehin / İpotek">
                  <option value="IPOTEK">İpotek Alacağı</option>
                  <option value="REHIN">Rehin Alacağı</option>
                </optgroup>
                <optgroup label="İlamlı Alacaklar">
                  <option value="ILAM">İlam</option>
                  <option value="NAFAKA">Nafaka</option>
                </optgroup>
                <optgroup label="Fer'i Alacaklar / Masraflar">
                  <option value="MASRAF">Masraf</option>
                  <option value="YARGILAMA_GIDERI">Yargılama Gideri</option>
                  <option value="VEKALET_UCRETI">Vekalet Ücreti</option>
                  <option value="ISLEMIS_FAIZ">İşlemiş Faiz</option>
                  <option value="CEZAI_SART">Cezai Şart</option>
                  <option value="HARC">Harç</option>
                  <option value="DIGER_FERI">Diğer Fer'i Alacak</option>
                </optgroup>
              </select>
            </div>
            <div>
              <label className="block text-[10px] text-gray-500 mb-0.5">Para Birimi</label>
              <select
                value={kalem.currency}
                disabled
                title="FR-7: Alacak kalemi dosya para biriminde olmalıdır; tutar çevrilmez."
                onChange={(e) => setKalem(prev => ({ ...prev, currency: e.target.value }))}
                className="w-full border rounded px-1.5 py-0.5 text-xs"
              >
                {CURRENCY_OPTIONS.map(opt => (
                  <option key={opt.value} value={opt.value}>{opt.label}</option>
                ))}
              </select>
              {!caseClaimCurrencyMatches(currency, kalem.currency) && <p role="alert" className="text-xs text-red-600">{CASE_CLAIM_CURRENCY_MESSAGE}</p>}
            </div>
            <div>
              <label className="block text-[10px] text-gray-500 mb-0.5">Vade/Keşide Tarihi *</label>
              {/* Debug: limitationStatus durumu */}
              {process.env.NODE_ENV === 'development' && limitationStatus && (
                <div className="text-[8px] text-purple-600 mb-0.5">
                  [DEBUG] Level: {limitationStatus.level}, Days: {limitationStatus.daysLeft}
                </div>
              )}
              <input
                type="date"
                value={kalem.vadeTarihi}
                onChange={(e) => {
                  const newValue = e.target.value;
                  if (newValue) {
                    setKalem(prev => ({ ...prev, vadeTarihi: newValue }));
                  }
                }}
                max="2100-12-31"
                min="1900-01-01"
                className={`w-full border rounded px-1.5 py-0.5 text-xs ${
                  limitationStatus?.level === 'RED' ? 'border-red-300 bg-red-50' :
                  limitationStatus?.level === 'YELLOW' ? 'border-yellow-300 bg-yellow-50' : ''
                }`}
              />
              {/* Zamanaşımı göstergesi */}
              {checkingLimitation && (
                <div className="mt-0.5 flex items-center gap-1 text-[9px] text-gray-400">
                  <Clock className="h-2.5 w-2.5 animate-spin" />
                  <span>Kontrol ediliyor...</span>
                </div>
              )}
              {!checkingLimitation && limitationStatus && limitationStatus.level !== 'GREEN' && (
                <div className={`mt-0.5 flex items-center gap-1 text-[9px] ${
                  limitationStatus.level === 'RED' ? 'text-red-600' :
                  limitationStatus.level === 'YELLOW' ? 'text-yellow-600' : 'text-gray-500'
                }`}>
                  <AlertCircle className="h-2.5 w-2.5" />
                  <span>
                    {limitationStatus.level === 'RED' && 'Zamanaşımı dolmuş!'}
                    {limitationStatus.level === 'YELLOW' && `${limitationStatus.daysLeft} gün kaldı`}
                    {limitationStatus.level === 'UNKNOWN' && 'Hesaplanamadı'}
                  </span>
                </div>
              )}
            </div>
            {/* İlamsız takiplerde faiz başlangıç seçimi - ayrı bir hücrede */}
            {["FATURA", "ASIL_ALACAK", "KIRA"].includes(kalem.kalemTuru) ? (
              <div>
                <label className="block text-[10px] text-gray-500 mb-0.5">Faiz Başlangıcı</label>
                <div className="flex gap-1">
                  <button
                    type="button"
                    onClick={() => setFaizBaslangicTercih("TAKIP")}
                    className={`flex-1 flex items-center justify-center gap-1 px-2 py-1 text-[10px] border rounded transition-colors ${
                      faizBaslangicTercih === "TAKIP" 
                        ? "bg-green-100 border-green-500 text-green-700" 
                        : "bg-white border-gray-300 text-gray-500 hover:bg-gray-50"
                    }`}
                    title="Faiz takip tarihinden başlar (Önerilen)"
                  >
                    <span className={`w-3 h-3 rounded-full border-2 flex items-center justify-center ${faizBaslangicTercih === "TAKIP" ? "border-green-500" : "border-gray-400"}`}>
                      {faizBaslangicTercih === "TAKIP" && <span className="w-1.5 h-1.5 rounded-full bg-green-500"></span>}
                    </span>
                    Takip Tarihi
                  </button>
                  <button
                    type="button"
                    onClick={() => setFaizBaslangicTercih("VADE")}
                    className={`flex-1 flex items-center justify-center gap-1 px-2 py-1 text-[10px] border rounded transition-colors ${
                      faizBaslangicTercih === "VADE" 
                        ? "bg-amber-100 border-amber-500 text-amber-700" 
                        : "bg-white border-gray-300 text-gray-500 hover:bg-gray-50"
                    }`}
                    title="Faiz vade tarihinden başlar"
                  >
                    <span className={`w-3 h-3 rounded-full border-2 flex items-center justify-center ${faizBaslangicTercih === "VADE" ? "border-amber-500" : "border-gray-400"}`}>
                      {faizBaslangicTercih === "VADE" && <span className="w-1.5 h-1.5 rounded-full bg-amber-500"></span>}
                    </span>
                    Vade Tarihi
                  </button>
                </div>
              </div>
            ) : (
              <div></div>
            )}

            <div>
              <label className="block text-[10px] text-gray-500 mb-0.5">Toplam Tutar (Evraktaki)</label>
              <input
                type="number"
                step="0.01"
                value={kalem.toplamTutar || ""}
                onChange={(e) => {
                  const val = parseFloat(e.target.value) || 0;
                  setKalem(prev => ({ 
                    ...prev, 
                    toplamTutar: val,
                    bakiyeTutar: prev.bakiyeTutar === 0 || prev.bakiyeTutar === prev.toplamTutar ? val : prev.bakiyeTutar
                  }));
                }}
                placeholder="0,00"
                className="w-full border rounded px-1.5 py-0.5 text-xs text-right"
              />
            </div>
            <div>
              <label className="block text-[10px] text-gray-500 mb-0.5">Bakiye Tutar (Takipte İstenen) *</label>
              <input
                type="number"
                step="0.01"
                value={kalem.bakiyeTutar || ""}
                onChange={(e) => setKalem(prev => ({ ...prev, bakiyeTutar: parseFloat(e.target.value) || 0 }))}
                placeholder="0,00"
                className="w-full border rounded px-1.5 py-0.5 text-xs text-right bg-blue-50"
              />
            </div>
            <div className="col-span-2">
              <label className="block text-[10px] text-gray-500 mb-0.5">Açıklama</label>
              <input
                type="text"
                value={kalem.aciklama}
                onChange={(e) => setKalem(prev => ({ ...prev, aciklama: e.target.value }))}
                placeholder="Örn: Kısmi ödeme yapıldı, bakiye alacak takibe konulmuştur."
                className="w-full border rounded px-1.5 py-0.5 text-[10px]"
              />
            </div>
          </div>

          {limitationFailed && (
            <div role="alert" className="mt-1.5 p-2 rounded text-[9px] bg-amber-50 border border-amber-200 text-amber-900">
              <p className="font-medium">Zamanaşımı denetlenemedi</p>
              <p className="mt-0.5">Sürenin dolup dolmadığı bilinmiyor. Kalemi böyle eklerseniz &quot;denetlenemedi&quot; olarak işaretli kalır.</p>
              <button type="button" onClick={() => setLimitationAttempt(n => n + 1)} className="mt-1 rounded border border-current px-2 py-0.5">
                Zamanaşımını yeniden denetle
              </button>
            </div>
          )}

          {/* Zamanaşımı Uyarısı - grid dışında */}
          {limitationStatus && limitationStatus.level !== 'GREEN' && (
            <div className={`mt-1.5 p-2 rounded text-[9px] ${
              limitationStatus.level === 'RED' 
                ? 'bg-red-50 border border-red-200 text-red-800' 
                : limitationStatus.level === 'YELLOW'
                  ? 'bg-yellow-50 border border-yellow-200 text-yellow-800'
                  : 'bg-gray-50 border border-gray-200 text-gray-700'
            }`}>
              <div className="flex items-start gap-1.5">
                <Clock className={`h-3 w-3 mt-0.5 flex-shrink-0 ${
                  limitationStatus.level === 'RED' ? 'text-red-600' :
                  limitationStatus.level === 'YELLOW' ? 'text-yellow-600' : 'text-gray-500'
                }`} />
                <div>
                  <p className="font-medium">
                    {limitationStatus.level === 'RED' && '⚠️ Zamanaşımı Riski (Süre Dolmuş Görünüyor)'}
                    {limitationStatus.level === 'YELLOW' && `⏰ Zamanaşımı Yaklaşıyor (${limitationStatus.daysLeft} gün kaldı)`}
                    {limitationStatus.level === 'UNKNOWN' && 'ℹ️ Zamanaşımı Hesaplanamadı'}
                  </p>
                  <p className="mt-0.5">{limitationStatus.message}</p>
                  {limitationStatus.legalBasis && (
                    <p className="mt-0.5 text-[8px] opacity-75">Dayanak: {limitationStatus.legalBasis}</p>
                  )}
                  {limitationStatus.level === 'RED' && (
                    <p className="mt-1 font-medium text-red-700">
                      Borçlu itiraz ederse takip iptal edilebilir. Takip başlatılmasının sonuçları alacaklıya aittir.
                    </p>
                  )}
                  {kalem.limitationWarning && limitationInput && !checkingLimitation && (
                    <LimitationWarningTrail key={kalem.limitationWarning.id} warningId={kalem.limitationWarning.id} {...limitationInput} />
                  )}
                </div>
              </div>
            </div>
          )}

          {/* Vade tarihi seçildiğinde uyarı - grid dışında */}
          {["FATURA", "ASIL_ALACAK", "KIRA"].includes(kalem.kalemTuru) && faizBaslangicTercih === "VADE" && (
            <div className="mt-1.5 p-2 bg-amber-50 border border-amber-200 rounded text-[9px] text-amber-800">
              <div className="flex items-start gap-1.5">
                <AlertCircle className="h-3 w-3 text-amber-600 mt-0.5 flex-shrink-0" />
                <div>
                  <p className="font-medium">Dikkat: Vade tarihinden faiz başlatılıyor</p>
                  <p className="mt-0.5">Borçlu tarafından temerrüt itirazı yapılması halinde faiz takip tarihinden başlatılmak üzere düzeltilmesi gerekebilir. (TBK m.117)</p>
                </div>
              </div>
            </div>
          )}

          {/* Faiz Ayarları */}
          <div className="mt-1.5 pt-1.5 border-t flex flex-wrap items-center gap-3">
            <span className="text-[10px] text-gray-500">Uygulanacak Faiz:</span>
            <div className="flex items-center gap-1">
              <span className="text-[10px] text-gray-400">Öncesi:</span>
              <select
                value={kalem.takipOncesiFaiz}
                onChange={(e) => { const oncesi = e.target.value; setKalem(prev => faizSecimiUygula(prev, { oncesi })); }}
                className="border rounded px-1 py-0.5 text-[10px]"
              >
                <option value="YOK">Faiz Yok</option>
                {interestTypeOptions(faizTurleri.katalog, kalem.currency, kalem.takipOncesiFaiz).map(opt => (
                  <option key={opt.value} value={opt.value} disabled={opt.disabled}>{opt.label}</option>
                ))}
              </select>
            </div>
            {(isUserRateInterestType(kalem.takipOncesiFaiz) || isUserRateInterestType(kalem.takipSonrasiFaiz)) && (
              <label className="flex items-center gap-1">
                <span className="text-[10px] text-gray-400">Yıllık oran (%):</span>
                <input
                  type="number"
                  min="0.01"
                  step="0.01"
                  value={kalem.faizOrani ?? ''}
                  onChange={(e) => {
                    const value = e.target.value === '' ? null : Number(e.target.value);
                    setKalem(prev => ({ ...prev, faizOrani: value }));
                  }}
                  className="w-24 border rounded px-1 py-0.5 text-[10px]"
                  aria-label="Yıllık sabit faiz oranı"
                />
              </label>
            )}
            {kalem.takipOncesiFaiz === 'YOK' && (
              <label className="flex flex-1 items-center gap-1 min-w-64">
                <span className="text-[10px] text-gray-400">Gerekçe:</span>
                <input
                  type="text"
                  value={kalem.faizsizGerekce}
                  onChange={(e) => setKalem(prev => ({ ...prev, faizsizGerekce: e.target.value }))}
                  className="flex-1 border rounded px-1 py-0.5 text-[10px]"
                  aria-label="Faizsiz takip gerekçesi"
                />
              </label>
            )}
            <div className="flex items-center gap-1">
              <span className="text-[10px] text-gray-400">Sonrası:</span>
              <select
                value={kalem.takipSonrasiFaiz}
                onChange={(e) => { const sonrasi = e.target.value; setKalem(prev => faizSecimiUygula(prev, { sonrasi })); }}
                className="border rounded px-1 py-0.5 text-[10px]"
              >
                <option value="YOK">Faiz Yok</option>
                {interestTypeOptions(faizTurleri.katalog, kalem.currency, kalem.takipSonrasiFaiz).map(opt => (
                  <option key={opt.value} value={opt.value} disabled={opt.disabled}>{opt.label}</option>
                ))}
              </select>
            </div>
            <label className="flex items-center gap-1 cursor-pointer ml-auto">
              <input
                type="checkbox"
                checked={kalem.hesaplanmisFaiz}
                onChange={(e) => setKalem(prev => ({ ...prev, hesaplanmisFaiz: e.target.checked }))}
                className="w-3 h-3 rounded border-gray-300"
              />
              <span className="text-[10px] text-gray-500">Hesaplanmış Faiz</span>
            </label>
          </div>
          {(isUserRateInterestType(kalem.takipOncesiFaiz) || isUserRateInterestType(kalem.takipSonrasiFaiz)) && (
            <details className="mt-1.5" open={(kalem.oranCizelgesi?.length ?? 0) > 0 || undefined} data-testid="oran-donemleri">
              <summary className="cursor-pointer text-[10px] text-blue-700">Oran dönemden döneme değişiyor</summary>
              <div className="mt-1 space-y-2">
                <p className="text-[10px] text-gray-600">Dosya açılınca bu dönemler ikinci kişinin onayına gider; onaylanana kadar dosya hesabı yukarıdaki tek oranla yapılır.</p>
                <RateScheduleRows rows={kalem.oranCizelgesi ?? []} currency="TRY" onChange={(oranCizelgesi) => setKalem(prev => ({ ...prev, oranCizelgesi }))} />
              </div>
            </details>
          )}
          {acilisBaglami && kalem.takipOncesiFaiz === "TTK_1530" && (
            <details className="mt-1.5" open data-testid="ttk1530-kosullari">
              <summary className="cursor-pointer text-[10px] text-blue-700">TTK 1530 koşulları</summary>
              <div className="mt-1 space-y-2">
                <p className="text-[10px] text-gray-600">Koşullar dosya açılınca ikinci kişinin onayına gider. Yazılmazsa ya da onaylanana kadar bu kalemin faizi hesaplanmaz.</p>
                <Ttk1530Fields form={kalem.ttk1530 ?? ttk1530FormOf()} onChange={(ttk1530) => setKalem(prev => ({ ...prev, ttk1530 }))} />
              </div>
            </details>
          )}
          {kalem.takipOncesiFaiz === "YOK" && kalem.faizsizGerekce === OFFICE_NO_INTEREST_REASON && (
            <p data-testid="faiz-buro-tercihi" className="mt-1 text-[10px] text-gray-600">
              {OFFICE_NO_INTEREST_NOTE}
              {isAttorneyFeeKind(kalem.kalemTuru) && " Ücrete ilamda hükmedildiyse kaynağını seçin; o kalemin faizi ayrıca belirlenir."}
            </p>
          )}
          <InterestTypeNotes katalog={faizTurleri.katalog} hata={faizTurleri.hata} onYenile={faizTurleri.yenile} secili={[kalem.takipOncesiFaiz, kalem.takipSonrasiFaiz]} currency={kalem.currency} />
          {hasSplitInterestSelection(kalem.takipOncesiFaiz, kalem.takipSonrasiFaiz) && (
            <p role="alert" data-testid="faiz-secimi-farkli" className="mt-1 text-[10px] text-amber-800">{SPLIT_INTEREST_MESSAGE}</p>
          )}

          {/* PR-i3: nested İlam yan-alacak girişi KALDIRILDI → yargılama gideri / vekalet ücreti /
              işlemiş faiz artık "Fer'i Alacaklar / Masraflar" dropdown'undan AYRI kalem girilir
              (tek-kaynak; çift-giriş yapısal imkânsız). Eski draft'lar restore'da otomatik göç eder. */}
        </div>

        {/* Çek Bilgileri */}
        {kalem.kalemTuru.startsWith("NAFAKA") && (kalem.nafakaAnahtari ? (
          <label className="block text-sm">
            {monthLabel(kalem.nafakaAnahtari.slice(-7))} nafakasının faiz başlangıcı
            <input
              type="date"
              value={kalem.nafakaFaizBaslangici ?? ""}
              onChange={(e) => setKalem(prev => ({ ...prev, nafakaFaizBaslangici: e.target.value || undefined }))}
              className="mt-1 w-full rounded-lg border px-3 py-2 text-sm"
            />
          </label>
        ) : (
          <p role="note" className="text-sm text-amber-800">{NAFAKA_MONTHLY_REQUIRED}</p>
        ))}

        {(TAKIP_TIPI_CONFIG[kalem.kalemTuru]?.komisyonOrani ?? 0) > 0 && (
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              checked={kalem.kambiyoKomisyonu ?? false}
              onChange={(e) => setKalem(prev => ({ ...prev, kambiyoKomisyonu: e.target.checked }))}
              className="mt-0.5"
            />
            <span>
              Kambiyo komisyonu iste (bedelin binde üçü)
              <span className="block text-xs text-gray-500">
                Dayanak: TTK m.{kalem.kalemTuru === "CEK" ? "810" : "725"}. Binde üç üst sınırdır. İşaretlenirse dosyaya ayrı kalem olarak yazılır.
              </span>
            </span>
          </label>
        )}

        {kalem.kalemTuru === "CEK" && kalem.cekBilgileri && (
          <div className="border rounded p-2 bg-white">
            <h3 className="font-medium text-xs mb-1.5 flex items-center gap-1">
              <CreditCard className="h-3 w-3 text-green-600" />
              Çek Bilgileri
            </h3>
            <p data-testid="cek-ibraz-notu" className={`mb-1 text-[10px] ${ibrazSorunu ? "text-red-700" : "text-gray-600"}`}>
              {ibrazSorunu ?? (documentedPresentmentDay(kalem.cekBilgileri)
                ? "Faiz ibraz gününden hesaplanır."
                : PRESENTMENT_MISSING_NOTE)}
            </p>
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-1.5">
              <div>
                <label htmlFor={`${ibrazId}-gun`} className="block text-[10px] text-gray-500 mb-0.5">İbraz günü (bilinmiyorsa boş bırakın)</label>
                <input
                  id={`${ibrazId}-gun`}
                  type="date"
                  value={kalem.cekBilgileri.ibrazTarihi}
                  onChange={(e) => setKalem(prev => ({
                    ...prev,
                    cekBilgileri: { ...prev.cekBilgileri!, ibrazTarihi: e.target.value }
                  }))}
                  className="w-full border rounded px-1.5 py-0.5 text-xs bg-blue-50"
                />
              </div>
              <div>
                <label htmlFor={`${ibrazId}-dayanak`} className="block text-[10px] text-gray-500 mb-0.5">İbraz gününün dayanağı</label>
                <input
                  id={`${ibrazId}-dayanak`}
                  type="text"
                  maxLength={300}
                  value={kalem.cekBilgileri.ibrazDayanagi ?? ""}
                  onChange={(e) => setKalem(prev => ({
                    ...prev,
                    cekBilgileri: { ...prev.cekBilgileri!, ibrazDayanagi: e.target.value }
                  }))}
                  placeholder={PRESENTMENT_SOURCE_EXAMPLE}
                  className="w-full border rounded px-1.5 py-0.5 text-xs bg-blue-50"
                />
              </div>
              <div>
                <label className="block text-[10px] text-gray-500 mb-0.5">Düzenleme Yeri</label>
                <input
                  type="text"
                  value={kalem.cekBilgileri.duzenlemeYeri}
                  onChange={(e) => setKalem(prev => ({
                    ...prev,
                    cekBilgileri: { ...prev.cekBilgileri!, duzenlemeYeri: e.target.value }
                  }))}
                  placeholder="İstanbul"
                  className="w-full border rounded px-1.5 py-0.5 text-xs"
                />
              </div>
              <div>
                <label className="block text-[10px] text-gray-500 mb-0.5">Çek Seri No *</label>
                <input
                  type="text"
                  value={kalem.cekBilgileri.cekSeriNo}
                  onChange={(e) => setKalem(prev => ({
                    ...prev,
                    cekBilgileri: { ...prev.cekBilgileri!, cekSeriNo: e.target.value }
                  }))}
                  placeholder="2068965"
                  className="w-full border rounded px-1.5 py-0.5 text-xs bg-yellow-50"
                />
              </div>
              <div>
                <label className="block text-[10px] text-gray-500 mb-0.5">Hesap No</label>
                <input
                  type="text"
                  value={kalem.cekBilgileri.hesapNo}
                  onChange={(e) => setKalem(prev => ({
                    ...prev,
                    cekBilgileri: { ...prev.cekBilgileri!, hesapNo: e.target.value }
                  }))}
                  className="w-full border rounded px-1.5 py-0.5 text-xs"
                />
              </div>
              <div className="col-span-2 lg:col-span-4">
                <label className="block text-[10px] text-gray-500 mb-0.5">Banka ve Şube *</label>
                <input
                  type="text"
                  value={kalem.cekBilgileri.bankaVeSube}
                  onChange={(e) => setKalem(prev => ({
                    ...prev,
                    cekBilgileri: { ...prev.cekBilgileri!, bankaVeSube: e.target.value }
                  }))}
                  placeholder="Türkiye İş Bankası - Buca/İzmir Şubesi"
                  className="w-full border rounded px-1.5 py-0.5 text-xs bg-yellow-50"
                />
              </div>
              <div className="col-span-2 flex items-end">
                <label className="inline-flex items-center gap-1.5 text-[11px] text-gray-700">
                  <input
                    type="checkbox"
                    data-testid="cek-karsiliksiz"
                    checked={kalem.cekBilgileri.karsiliksiz === true}
                    onChange={(e) => setKalem(prev => ({
                      ...prev,
                      cekBilgileri: {
                        ...prev.cekBilgileri!,
                        karsiliksiz: e.target.checked,
                        karsiliksizTarihi: e.target.checked ? prev.cekBilgileri?.karsiliksizTarihi : undefined,
                      },
                    }))}
                  />
                  Çek karşılıksız çıktı
                </label>
              </div>
              <div className="col-span-2">
                <label className="block text-[10px] text-gray-500 mb-0.5">Karşılıksız Tarihi</label>
                <input
                  type="date"
                  data-testid="cek-karsiliksiz-tarihi"
                  disabled={kalem.cekBilgileri.karsiliksiz !== true}
                  value={kalem.cekBilgileri.karsiliksizTarihi || ""}
                  onChange={(e) => setKalem(prev => ({
                    ...prev,
                    cekBilgileri: { ...prev.cekBilgileri!, karsiliksizTarihi: e.target.value || undefined }
                  }))}
                  className="w-full border rounded px-1.5 py-0.5 text-xs disabled:bg-gray-50"
                />
              </div>
              <p className="col-span-2 lg:col-span-4 text-[10px] text-gray-500">
                Çek tazminatı yalnız karşılıksız işareti ve tarihi girildiğinde sunucuda taslak olarak hesaplanır; kesin
                kalem onaydan sonra oluşur.
              </p>
            </div>
          </div>
        )}

        {/* Senet Bilgileri */}
        {kalem.kalemTuru === "SENET" && (
          <div className="border rounded p-2 bg-white">
            <h3 className="font-medium text-xs mb-1 flex items-center gap-1">
              <FileText className="h-3 w-3 text-purple-600" />
              Senet / Bono Bilgileri
            </h3>
            <div className="grid grid-cols-2 gap-1.5">
              <div>
                <label className="block text-[10px] text-gray-500 mb-0.5">Senet/Bono No</label>
                <input
                  type="text"
                  value={kalem.senetBilgileri?.senetNo || ""}
                  onChange={(e) => setKalem(prev => ({
                    ...prev,
                    senetBilgileri: { ...prev.senetBilgileri, senetNo: e.target.value, duzenlemeYeri: prev.senetBilgileri?.duzenlemeYeri || "", duzenlemeTarihi: prev.senetBilgileri?.duzenlemeTarihi || "" }
                  }))}
                  placeholder="Senet seri/no"
                  className="w-full border rounded px-1.5 py-0.5 text-xs"
                />
              </div>
              <div>
                <label className="block text-[10px] text-gray-500 mb-0.5">Düzenleme Yeri</label>
                <input
                  type="text"
                  value={kalem.senetBilgileri?.duzenlemeYeri || ""}
                  onChange={(e) => setKalem(prev => ({
                    ...prev,
                    senetBilgileri: { ...prev.senetBilgileri, duzenlemeYeri: e.target.value, duzenlemeTarihi: prev.senetBilgileri?.duzenlemeTarihi || "" }
                  }))}
                  placeholder="İstanbul"
                  className="w-full border rounded px-1.5 py-0.5 text-xs"
                />
              </div>
              <div>
                <label className="block text-[10px] text-gray-500 mb-0.5">Düzenleme Tarihi</label>
                <input
                  type="date"
                  value={kalem.senetBilgileri?.duzenlemeTarihi || ""}
                  onChange={(e) => setKalem(prev => ({
                    ...prev,
                    senetBilgileri: { ...prev.senetBilgileri, duzenlemeTarihi: e.target.value, duzenlemeYeri: prev.senetBilgileri?.duzenlemeYeri || "" }
                  }))}
                  className="w-full border rounded px-1.5 py-0.5 text-xs"
                />
              </div>
            </div>
          </div>
        )}

        {/* Fatura Bilgileri */}
        {kalem.kalemTuru === "FATURA" && (
          <div className="border rounded p-2 bg-white">
            <h3 className="font-medium text-xs mb-1 flex items-center gap-1">
              <Receipt className="h-3 w-3 text-blue-600" />
              Fatura Bilgileri
            </h3>
            <div className="grid grid-cols-2 gap-1.5">
              <div>
                <label className="block text-[10px] text-gray-500 mb-0.5">Fatura No</label>
                <input
                  type="text"
                  value={kalem.faturaBilgileri?.faturaNo || ""}
                  onChange={(e) => setKalem(prev => ({
                    ...prev,
                    faturaBilgileri: { ...prev.faturaBilgileri, faturaNo: e.target.value, faturaTarihi: prev.faturaBilgileri?.faturaTarihi || "" }
                  }))}
                  placeholder="FTR-2025-001"
                  className="w-full border rounded px-1.5 py-0.5 text-xs"
                />
              </div>
              <div>
                <label className="block text-[10px] text-gray-500 mb-0.5">Fatura Tarihi</label>
                <input
                  type="date"
                  value={kalem.faturaBilgileri?.faturaTarihi || ""}
                  onChange={(e) => setKalem(prev => ({
                    ...prev,
                    faturaBilgileri: { ...prev.faturaBilgileri, faturaTarihi: e.target.value, faturaNo: prev.faturaBilgileri?.faturaNo || "" }
                  }))}
                  className="w-full border rounded px-1.5 py-0.5 text-xs"
                />
              </div>
            </div>
          </div>
        )}

        {/* İlam Bilgileri */}
        {kalem.kalemTuru === "ILAM" && (
          <div className="border rounded p-2 bg-white">
            <h3 className="font-medium text-xs mb-1 flex items-center gap-1">
              <FileText className="h-3 w-3 text-red-600" />
              İlam Bilgileri
            </h3>
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-1.5">
              <div className="col-span-2">
                <label className="block text-[10px] text-gray-500 mb-0.5">Mahkeme Adı *</label>
                <input
                  type="text"
                  value={kalem.ilamBilgileri?.mahkemeAdi || ""}
                  onChange={(e) => setKalem(prev => ({
                    ...prev,
                    ilamBilgileri: { 
                      ...prev.ilamBilgileri, 
                      mahkemeAdi: e.target.value,
                      esasNo: prev.ilamBilgileri?.esasNo || "",
                      kararNo: prev.ilamBilgileri?.kararNo || "",
                      ilamTarihi: prev.ilamBilgileri?.ilamTarihi || ""
                    }
                  }))}
                  placeholder="İstanbul 1. Asliye Hukuk Mahkemesi"
                  className="w-full border rounded px-1.5 py-0.5 text-xs bg-yellow-50"
                />
              </div>
              <div>
                <label className="block text-[10px] text-gray-500 mb-0.5">Esas No *</label>
                <input
                  type="text"
                  value={kalem.ilamBilgileri?.esasNo || ""}
                  onChange={(e) => setKalem(prev => ({
                    ...prev,
                    ilamBilgileri: { 
                      ...prev.ilamBilgileri, 
                      esasNo: e.target.value,
                      mahkemeAdi: prev.ilamBilgileri?.mahkemeAdi || "",
                      kararNo: prev.ilamBilgileri?.kararNo || "",
                      ilamTarihi: prev.ilamBilgileri?.ilamTarihi || ""
                    }
                  }))}
                  placeholder="2024/123"
                  className="w-full border rounded px-1.5 py-0.5 text-xs bg-yellow-50"
                />
              </div>
              <div>
                <label className="block text-[10px] text-gray-500 mb-0.5">Karar No *</label>
                <input
                  type="text"
                  value={kalem.ilamBilgileri?.kararNo || ""}
                  onChange={(e) => setKalem(prev => ({
                    ...prev,
                    ilamBilgileri: { 
                      ...prev.ilamBilgileri, 
                      kararNo: e.target.value,
                      mahkemeAdi: prev.ilamBilgileri?.mahkemeAdi || "",
                      esasNo: prev.ilamBilgileri?.esasNo || "",
                      ilamTarihi: prev.ilamBilgileri?.ilamTarihi || ""
                    }
                  }))}
                  placeholder="2024/456"
                  className="w-full border rounded px-1.5 py-0.5 text-xs bg-yellow-50"
                />
              </div>
              <div className="col-span-2">
                <label className="block text-[10px] text-gray-500 mb-0.5">İlam Tarihi</label>
                <input
                  type="date"
                  value={kalem.ilamBilgileri?.ilamTarihi || ""}
                  onChange={(e) => setKalem(prev => ({
                    ...prev,
                    ilamBilgileri: {
                      ...prev.ilamBilgileri,
                      ilamTarihi: e.target.value,
                      mahkemeAdi: prev.ilamBilgileri?.mahkemeAdi || "",
                      esasNo: prev.ilamBilgileri?.esasNo || "",
                      kararNo: prev.ilamBilgileri?.kararNo || ""
                    }
                  }))}
                  className="w-full border rounded px-1.5 py-0.5 text-xs"
                />
              </div>
              <div className="col-span-2">
                <label className="block text-[10px] text-gray-500 mb-0.5" htmlFor="ilam-kesinlesme-tarihi">Kesinleşme Tarihi</label>
                <input
                  id="ilam-kesinlesme-tarihi"
                  data-testid="ilam-kesinlesme-tarihi"
                  type="date"
                  value={kalem.ilamBilgileri?.kesinlesmeTarihi || ""}
                  onChange={(e) => setKalem(prev => ({
                    ...prev,
                    ilamBilgileri: {
                      ...prev.ilamBilgileri,
                      kesinlesmeTarihi: e.target.value,
                      mahkemeAdi: prev.ilamBilgileri?.mahkemeAdi || "",
                      esasNo: prev.ilamBilgileri?.esasNo || "",
                      kararNo: prev.ilamBilgileri?.kararNo || "",
                      ilamTarihi: prev.ilamBilgileri?.ilamTarihi || ""
                    }
                  }))}
                  title="Yalnız kayıt: faiz başlangıcı bu alandan türetilmez"
                  className="w-full border rounded px-1.5 py-0.5 text-xs"
                />
              </div>
            </div>
          </div>
        )}


        {/* Kira Bilgileri (PR-2c-2: dönem) */}
        {kalem.kalemTuru === "KIRA" && (
          <div className="border rounded p-2 bg-white">
            <h3 className="font-medium text-xs mb-1 flex items-center gap-1">
              <Clock className="h-3 w-3 text-green-600" />
              Kira Dönemi
            </h3>
            <div className="grid grid-cols-2 gap-1.5">
              <div>
                <label className="block text-[10px] text-gray-500 mb-0.5">Dönem Başlangıç</label>
                <input
                  type="date"
                  value={kalem.kiraBilgileri?.donemBaslangic || ""}
                  onChange={(e) => setKalem(prev => ({
                    ...prev,
                    kiraBilgileri: { ...prev.kiraBilgileri, donemBaslangic: e.target.value, donemBitis: prev.kiraBilgileri?.donemBitis || "" }
                  }))}
                  className="w-full border rounded px-1.5 py-0.5 text-xs"
                />
              </div>
              <div>
                <label className="block text-[10px] text-gray-500 mb-0.5">Dönem Bitiş</label>
                <input
                  type="date"
                  value={kalem.kiraBilgileri?.donemBitis || ""}
                  onChange={(e) => setKalem(prev => ({
                    ...prev,
                    kiraBilgileri: { ...prev.kiraBilgileri, donemBitis: e.target.value, donemBaslangic: prev.kiraBilgileri?.donemBaslangic || "" }
                  }))}
                  className="w-full border rounded px-1.5 py-0.5 text-xs"
                />
              </div>
            </div>
          </div>
        )}

        {/* AÇILIŞ BEYANLARI — vekâlet ücreti kaynağı · ilam bilgisi · faiz · borçlu sorumluluğu (yalnız yeni dosya formu) */}
        {openingDeclarations && (
          <div className="border rounded p-2 bg-slate-50/60">
            <OpeningClaimDeclarationFields
              kalemTuru={kalem.kalemTuru}
              value={kalem.acilisBeyani}
              onChange={(next) => setKalem(prev => ({ ...prev, acilisBeyani: next }))}
              ilamBilgileri={kalem.ilamBilgileri}
              onIlamChange={(next) => setKalem(prev => ({
                ...prev,
                ilamBilgileri: {
                  ...prev.ilamBilgileri,
                  ...next,
                  mahkemeAdi: next.mahkemeAdi ?? prev.ilamBilgileri?.mahkemeAdi ?? "",
                  esasNo: next.esasNo ?? prev.ilamBilgileri?.esasNo ?? "",
                  kararNo: next.kararNo ?? prev.ilamBilgileri?.kararNo ?? "",
                  ilamTarihi: next.ilamTarihi ?? prev.ilamBilgileri?.ilamTarihi ?? "",
                },
              }))}
              debtors={openingDeclarations.debtors}
              interestIsNone={kalem.takipOncesiFaiz === "YOK"}
              asksInterestSource={asksJudgmentInterestSource(kalem)}
              unavailableReason={openingDeclarations.unavailableReason?.(kalem.kalemTuru) ?? null}
              copySourceLabel={openingDeclarations.copySource?.label ?? null}
              onCopyFromLast={() => {
                const source = openingDeclarations.copySource;
                if (!source) return;
                // Kullanıcının açık eylemi: ilam bilgisi, faiz beyanı ve sorumluluk seçimi kopyalanır. Vekâlet ücreti kaynağı
                // kaleme özgüdür, kopyalanmaz.
                const copied = normalizeOpeningClaimDeclaration(source.acilisBeyani);
                setKalem(prev => ({
                  ...prev,
                  acilisBeyani: {
                    ...copied,
                    vekaletUcretiKaynagi: normalizeOpeningClaimDeclaration(prev.acilisBeyani).vekaletUcretiKaynagi,
                    ilamKaynakli: copied.ilamKaynakli || source.kalemTuru === "ILAM",
                  },
                  ...(source.ilamBilgileri
                    ? {
                        ilamBilgileri: {
                          ...source.ilamBilgileri,
                          mahkemeAdi: source.ilamBilgileri.mahkemeAdi ?? "",
                          esasNo: source.ilamBilgileri.esasNo ?? "",
                          kararNo: source.ilamBilgileri.kararNo ?? "",
                          ilamTarihi: source.ilamBilgileri.ilamTarihi ?? "",
                        },
                      }
                    : {}),
                }));
              }}
            />
          </div>
        )}

        {/* İHTİYATİ HACİZ — YR-2 (talimat tercihi 26.12.2026, kesin onay ayrıca alınacak): girilen bilgi kaydedilmediği için kapalı */}
        <div className="border rounded p-2 bg-white" data-testid="ihtiyati-haciz-kapali">
          <h3 className="font-medium text-xs flex items-center gap-1">
            <Shield className="h-3 w-3 text-orange-600" />
            İhtiyati Haciz
          </h3>
          <p className="mt-1 text-[10px] text-gray-600">
            Bu ekrandan ihtiyati haciz bilgisi kaydedilmez. Karar ve teminat bilgisini dosyanın “Genel Not” alanına yazın.
          </p>
        </div>
      </div>

      {/* SAĞ PANEL - Hesap Özeti */}
      <div className="w-72 max-lg:w-full border-t pt-2 lg:border-t-0 lg:pt-0 lg:border-l lg:pl-2 flex flex-col lg:min-h-[520px]">
        <div className="bg-white pb-1">
          <div className="flex items-center justify-between mb-0.5">
            <h3 className="font-medium text-xs flex items-center gap-1">
              <Receipt className="h-3 w-3 text-purple-600" />
              Hesap Özeti
            </h3>
            <input
              type="date"
              value={hesapTarihi}
              onChange={(e) => setHesapTarihi(e.target.value)}
              className="border rounded px-1 py-0.5 text-[10px]"
              title="Hesap Tarihi"
            />
          </div>
          {ozetGosterilir && (
            <p className="text-[10px] text-gray-400">
              Takip: {new Date(takipTarihi).toLocaleDateString('tr-TR')} → Hesap: {new Date(hesapTarihi).toLocaleDateString('tr-TR')}
            </p>
          )}
        </div>

        {!ozetGosterilir ? (
          <div className="flex-1 flex flex-col items-center justify-center py-3 text-gray-500">
            <Calculator className="h-6 w-6 mx-auto mb-1 text-gray-300" />
            <p className="text-[10px]">Tutar girin, otomatik hesaplanacak</p>
          </div>
        ) : (
          <div className="flex flex-col flex-1">
            {/* Çek bilgileri eksikse uyarı */}
            {kalem.kalemTuru === "CEK" && kalem.cekBilgileri && (!kalem.cekBilgileri.cekSeriNo || !kalem.cekBilgileri.bankaVeSube) && (
              <div className="mb-1 p-1.5 bg-amber-50 border border-amber-200 rounded text-[9px] text-amber-700">
                <div className="flex items-center gap-1">
                  <AlertCircle className="h-3 w-3 flex-shrink-0" />
                  <span>Çek bilgileri eksik (seri no, banka). Takip talebi için gerekli.</span>
                </div>
              </div>
            )}
            {/* Para birimi bağlamı: dövizli / dosyayla uyuşmayan kalemde oranlı kalemler hesaplanmadı, tek toplam gösterilmedi (sunucu metni) */}
            {paraBirimiKisitli && paraBirimiDurumu?.mesaj && (
              <div data-testid="kalem-hesap-para-birimi-uyari" className="mb-1 p-1.5 bg-amber-50 border border-amber-200 rounded text-[9px] text-amber-800">
                {paraBirimiDurumu.mesaj}
              </div>
            )}
            {/* Masraf hesaplanamadı: neden (sunucu metni); satırlar 0,00 yerine "hesaplanamadı" yazar */}
            {masrafHesaplanamadi && (
              <div data-testid="kalem-hesap-masraf-hesaplanamadi" className="mb-1 p-1.5 bg-amber-50 border border-amber-200 rounded text-[9px] text-amber-800">
                {masrafHesaplanamadi.mesaj}
              </div>
            )}
            {faizHesaplanamadi && (
              <div data-testid="kalem-hesap-faiz-hesaplanamadi" className="mb-1 p-1.5 bg-amber-50 border border-amber-200 rounded text-[9px] text-amber-800">
                {faizHesaplanamadi.mesaj}
              </div>
            )}
            {ozetBaglami?.vekaletUcretiDayanagi && !paraBirimiKisitli && (
              <p data-testid="kalem-hesap-vekalet-ucreti-dayanagi" className="mb-1 text-[9px] text-gray-500">
                Vekâlet ücreti: {ozetBaglami.vekaletUcretiDayanagi.aciklama} Borçlu ödeme süresinde öderse{" "}
                {formatCurrency(ozetBaglami.vekaletUcretiDayanagi.odemeSuresindeTutar)}.{" "}
                <a href={ozetBaglami.vekaletUcretiDayanagi.tarife.kaynak} target="_blank" rel="noopener noreferrer" className="underline">Resmî Gazete</a>
              </p>
            )}
            {/* Hesap Özeti Satırları */}
            <div className="flex-1 space-y-0 pr-1 text-[10px]">
            {hesapOzeti.map((satir) => {
              // Bölüm başlıkları - üst çizgi ve arka plan ile vurgula
              const isTakipTutari = satir.key === "takip_tutari";
              const isIcraMasraflari = satir.key === "icra_masraflari";
              const isToplamBorc = satir.key === "toplam_borc";
              const isSonBorc = satir.key === "son_borc";
              const isVekaletUcreti = satir.key === "vekalet_ucreti";
              const isTakipSonrasiFaiz = satir.key === "takip_sonrasi_faiz";
              
              const isBolumBasligi = isTakipTutari || isIcraMasraflari || isVekaletUcreti || isTakipSonrasiFaiz || isToplamBorc || isSonBorc;
              const isAltBaslik = ["pesin_harc_dahil_tahsil", "pesin_harc_haric_tahsil"].includes(satir.key);
              
              if (satir.key === "tahsil_0") {
                return (
                  <div key="tahsil_baslik" className="pt-1.5 mt-1.5 border-t-2 border-gray-400">
                    <p className="text-[10px] font-medium text-gray-500 mb-0.5">Tahsil Harcı Oranlarına Göre Son Borç</p>
                    {tahsilOranlariGecerli ? (
                      <div className="flex justify-between py-0 text-gray-500">
                        <span>{satir.label}</span>
                        <span>{satirTutari(satir)}</span>
                      </div>
                    ) : (
                      <div data-testid="kalem-hesap-tahsil-oranlari-durum" className="py-0 text-gray-500">
                        {satirTutari(satir)}
                      </div>
                    )}
                  </div>
                );
              }

              if (satir.key.startsWith("tahsil_")) {
                // Oran tablosu geçerli tutar değilse satırlar tek tek yazılmaz (durum yukarıda bir kez yazıldı)
                if (!tahsilOranlariGecerli) return null;
                return (
                  <div key={satir.key} className="flex justify-between py-0 text-gray-500">
                    <span>{satir.label}</span>
                    <span>{satirTutari(satir)}</span>
                  </div>
                );
              }

              // Takip Tutarı - mavi arka plan
              if (isTakipTutari) {
                return (
                  <div
                    key={satir.key}
                    className="flex justify-between py-1 px-1.5 -mx-1.5 mt-1 border-t-2 border-blue-300 bg-blue-50 rounded"
                  >
                    <span className="font-semibold text-blue-800">TAKİP TUTARI</span>
                    <span className={toplamSinifi(satir.key, "font-bold text-blue-700")}>{satirTutari(satir)}</span>
                  </div>
                );
              }

              // İcra Masrafları - gri arka plan
              if (isIcraMasraflari) {
                return (
                  <div
                    key={satir.key}
                    className="flex justify-between py-1 px-1.5 -mx-1.5 mt-1 border-t border-gray-300 bg-gray-100 rounded"
                  >
                    <span className="font-semibold text-gray-700">İCRA MASRAFLARI</span>
                    <span className="font-semibold text-gray-700">{satirTutari(satir)}</span>
                  </div>
                );
              }

              // Toplam Borç - koyu mavi arka plan
              if (isToplamBorc) {
                return (
                  <div
                    key={satir.key}
                    className="flex justify-between py-1.5 px-1.5 -mx-1.5 mt-1.5 border-t-2 border-blue-400 bg-blue-100 rounded"
                  >
                    <span className="font-bold text-blue-900">TOPLAM BORÇ</span>
                    <span className={toplamSinifi(satir.key, "font-bold text-blue-800")}>{satirTutari(satir)}</span>
                  </div>
                );
              }

              // Son Borç - yeşil arka plan (en önemli)
              if (isSonBorc) {
                return (
                  <div
                    key={satir.key}
                    className="flex justify-between py-2 px-1.5 -mx-1.5 mt-1.5 border-t-2 border-green-400 bg-green-100 rounded"
                  >
                    <span className="font-bold text-green-900">SON BORÇ</span>
                    <span className={toplamSinifi(satir.key, "font-bold text-lg text-green-700")}>{satirTutari(satir)}</span>
                  </div>
                );
              }

              return (
                <div
                  key={satir.key}
                  className={`flex justify-between py-0 ${
                    isVekaletUcreti || isTakipSonrasiFaiz ? "border-t border-gray-200 pt-0.5 mt-0.5" : ""
                  } ${isAltBaslik ? "text-gray-400" : ""} ${satir.kapsamDisi ? "gap-2" : ""}`}
                >
                  <span className={`${satir.bold ? "font-semibold" : "text-gray-600"} ${satir.kapsamDisi ? "shrink-0" : ""}`}>
                    {satir.label} {satir.bold && !["son_borc", "toplam_borc"].includes(satir.key) ? "=" : ""}
                  </span>
                  {/* Hesaba katılmayan satırın nedeni uzun metindir: dar panelde satır içinde kırılır (yatay taşma olmaz). */}
                  <span className={`text-right ${satir.kapsamDisi ? "min-w-0 break-words text-[10px] leading-tight text-amber-700" : ""} ${
                    satir.color === "green" ? "text-green-600 font-bold" : 
                    satir.color === "blue" ? "text-blue-600 font-semibold" : 
                    satir.color === "orange" ? "text-orange-600 font-semibold" : 
                    satir.bold ? "font-semibold" : ""
                  }`}>
                    {satirTutari(satir)}
                  </span>
                </div>
              );
            })}
            </div>

            {/* FAİZ DÖKÜMÜ PREVIEW PANELİ */}
            {(faizSegmentleri.takipOncesi.length > 0 || faizSegmentleri.takipSonrasi.length > 0) && (
              <div className="mt-1.5 pt-1.5 border-t">
                <button
                  type="button"
                  onClick={() => setFaizDokumuVisible(!faizDokumuVisible)}
                  className="w-full flex items-center justify-between px-2 py-1 bg-blue-50 hover:bg-blue-100 rounded text-[10px] text-blue-700 transition-colors"
                >
                  <span className="flex items-center gap-1">
                    <Calculator className="h-3 w-3" />
                    Faiz dökümü
                  </span>
                  {faizDokumuVisible ? (
                    <ChevronDown className="h-3 w-3" />
                  ) : (
                    <ChevronRight className="h-3 w-3" />
                  )}
                </button>
                
                {faizDokumuVisible && (
                  // Soru 56-A: doğrulanmamış faiz tutarı uyarıyla görünür, yazdırmaya girmez
                  <div className="mt-1.5 space-y-2 print:hidden">
                    <UnverifiedInterestNotice className="text-[10px]" />
                    <InterestPeriodTable baslik="Takip öncesi faiz" donemler={faizSegmentleri.takipOncesi} tutarYaz={(t) => formatCurrency(t, kalem.currency)} />
                    <InterestPeriodTable baslik="Takip sonrası faiz" donemler={faizSegmentleri.takipSonrasi} tutarYaz={(t) => formatCurrency(t, kalem.currency)} />
                    <p className="text-[10px] text-gray-500">Bu döküm ön izlemedir; dosya açılınca hesap kayıtlı alacaklardan yeniden yapılır.</p>
                  </div>
                )}
              </div>
            )}

            {/* Kaydet ve İndirme Butonları */}
            <div className="pt-1.5 mt-1.5 border-t bg-white flex-shrink-0 space-y-1.5">
              <button
                type="button"
                onClick={() => {
                  if (onItemsChange) {
                    onItemsChange([{
                      ...kalem,
                      hesapOzeti: hesapOzeti,
                      isCalculated: true,
                    }]);
                  }
                  alert("Alacak kalemi kaydedildi!");
                }}
                className="w-full flex items-center justify-center gap-1 px-2 py-1.5 bg-green-600 text-white rounded hover:bg-green-700 font-medium text-xs"
              >
                <FileText className="h-3 w-3" />
                Kaydet
              </button>
              
              {/* Masraf hesaplanamadıysa taslak PDF / XML pasif; neden görünür (Word takip tutarını kullanır, etkilenmez) */}
              {isCalculated && hesapOzeti.length > 0 && taslakBelgeEngelli && (
                <p data-testid="taslak-belge-engel-notu" className="text-[9px] text-amber-800">
                  {TASLAK_BELGE_ENGEL_MESAJI}
                </p>
              )}
              {/* Y-60 (16-A): kayıtlı müvekkilin numarasını sunucu yazar; yetki yoksa boş kalacağı indirmeden önce söylenir */}
              {isCalculated && hesapOzeti.length > 0 && sunucununYazacagiTaraflar.length > 0 && (
                <p data-testid="taslak-belge-sunucu-kimlik-notu" className="text-[9px] text-gray-600">
                  Kimlik / vergi numarasını sunucu yazar: {sunucununYazacagiTaraflar.join(', ')}. Numara yalnız aşağıda seçtiğiniz
                  dosyanın müvekkili ve siz o dosyada görevliyseniz yazılır; yoksa boş kalır ve belgede nedeni yazar.
                </p>
              )}
              {isCalculated && hesapOzeti.length > 0 && kimlikMuvekkilleri.length > 0 && (
                <DraftIdentityCaseSelect clientIds={kimlikMuvekkilleri} value={kimlikDosyasi} onChange={setSecilenKimlikDosyasi} onLoaded={setGecerliKimlikDosyalari} />
              )}
              {/* Y-60: maskeli gelen numara hiçbir çıktıya yazılmaz; eksik kaldığı indirmeden önce söylenir */}
              {isCalculated && hesapOzeti.length > 0 && maskeliKimlikliTaraflar.length > 0 && (
                <p data-testid="taslak-belge-maskeli-kimlik-notu" className="text-[9px] text-amber-800">
                  Kimlik / vergi numarası taslak belgeye yazılmaz: {maskeliKimlikliTaraflar.join(', ')}. Numara bu ekrana maskeli
                  gelir. Belgeyi kullanmadan önce numarayı elle ekleyin.
                </p>
              )}
              {/* FINAL-R04: borçlunun adresi taslakta sessizce boş kalmaz; kapsam dışı kayıtlı borçluda kayıttaki bilgi açıklanmaz */}
              {isCalculated && hesapOzeti.length > 0 && (adresiAcilistaGelecekler.length > 0 || adressizBorclular.length > 0 || kullanilamayanAdresliler.length > 0) && (
                <p data-testid="taslak-belge-borclu-notu" className="text-[9px] text-amber-800">
                  {adresiAcilistaGelecekler.length > 0 && (
                    <>Taslakta sizin yazdığınız ad kullanılır; kayıtlı ad ve adres dosya açılınca kayıttan gelir: {adresiAcilistaGelecekler.join(', ')}. </>
                  )}
                  {adressizBorclular.length > 0 && <>Adresi olmayan borçlu: {adressizBorclular.join(', ')}. Taslakta adres boş kalır. </>}
                  {kullanilamayanAdresliler.length > 0 && (
                    <>Kayıtlı adresleri kendiliğinden kullanılamayan borçlu: {kullanilamayanAdresliler.join(', ')} (adres tebligata elverişsiz
                    ya da borçlunun kendi adresi sayılmıyor). Taslakta adres boş kalır; Borçlu adımında adres seçin.</>
                  )}
                </p>
              )}
              {/* Takip Talebi İndirme Butonları */}
              {isCalculated && hesapOzeti.length > 0 && (
                <div className="flex gap-1">
                  <button
                    type="button"
                    onClick={() => taslakBelgeIndir("Word")}
                    disabled={taslakWordEngelli}
                    title={taslakWordEngelli ? TASLAK_BELGE_ENGEL_MESAJI : undefined}
                    className="flex-1 flex items-center justify-center gap-1 px-2 py-1.5 bg-blue-600 text-white rounded hover:bg-blue-700 text-[10px] disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    <FileText className="h-3 w-3" />
                    Word
                  </button>
                  <button
                    type="button"
                    onClick={() => taslakBelgeIndir("PDF")}
                    disabled={taslakBelgeEngelli}
                    title={taslakBelgeEngelli ? TASLAK_BELGE_ENGEL_MESAJI : undefined}
                    data-testid="taslak-belge-pdf"
                    className="flex-1 flex items-center justify-center gap-1 px-2 py-1.5 bg-red-600 text-white rounded hover:bg-red-700 text-[10px] disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-gray-400"
                  >
                    <FileText className="h-3 w-3" />
                    PDF
                  </button>
                  <button
                    type="button"
                    onClick={() => taslakBelgeIndir("XML")}
                    disabled={taslakBelgeEngelli}
                    title={taslakBelgeEngelli ? TASLAK_BELGE_ENGEL_MESAJI : "XML (UYAP dosyası değildir)"}
                    data-testid="taslak-belge-xml"
                    className="flex-1 flex items-center justify-center gap-1 px-2 py-1.5 bg-green-600 text-white rounded hover:bg-green-700 text-[10px] disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-gray-400"
                  >
                    <FileText className="h-3 w-3" />
                    XML
                  </button>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export default ProfessionalClaimItemForm;

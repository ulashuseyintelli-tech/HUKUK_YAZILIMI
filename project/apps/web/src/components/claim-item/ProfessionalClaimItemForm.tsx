"use client";

import { OpeningClaimDeclarationFields, type OpeningIlamInfo } from "./opening/OpeningClaimDeclarationFields";
import {
  OPENING_INTEREST_DISPOSITION_NOTES,
  normalizeOpeningClaimDeclaration,
  openingInterestDisposition,
  type OpeningClaimDeclaration,
  type OpeningInterestDisposition,
} from "@/lib/case-opening-claims";
import { isPrincipalClaimKalemTuru } from "@/lib/case-due-payload";
import { useState, useEffect, useCallback, useRef } from "react";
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
import { buildCekPreviewRequest, CHECK_PENALTY_DRAFT_NOTICE, type CheckPenaltyPreviewDebtor } from "@/lib/check-penalty-formation";
import { LimitationBanner, LimitationStatus } from "@/components/limitation/LimitationWarningModal";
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
  /** Faiz türü değiştirilebilir mi? (kambiyo için false) */
  canOverrideInterest?: boolean;
}

const TAKIP_TIPI_CONFIG: Record<string, TakipTipiConfig> = {
  CEK: {
    label: "Çek",
    faizTuru: "TICARI_DEGISEN", // TTK gereği zorunlu
    tazminatOrani: 0.10,
    komisyonOrani: 0.003,
    zorunluAlanlar: ["tutar", "vadeTarihi", "cekSeriNo", "bankaVeSube"],
    ekBilgiler: "cekBilgileri",
    defaultCommercial: true,
    canOverrideInterest: false, // Kambiyo için değiştirilemez
  },
  SENET: {
    label: "Senet/Bono",
    faizTuru: "TICARI_DEGISEN", // TTK gereği zorunlu
    tazminatOrani: 0,
    komisyonOrani: 0.003,
    zorunluAlanlar: ["tutar", "vadeTarihi"],
    ekBilgiler: "senetBilgileri",
    defaultCommercial: true,
    canOverrideInterest: false, // Kambiyo için değiştirilemez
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

const FAIZ_TURU_OPTIONS = [
  { value: "YOK", label: "Faiz Yok", rate: 0, variable: false },
  // ═══════════════════════════════════════════════════════════════════════════
  // TİCARİ FAİZ SEÇENEKLERİ
  // ═══════════════════════════════════════════════════════════════════════════
  { 
    value: "TICARI_DEGISEN", 
    label: "Ticari - TCMB Avans (Değişen Oran)", 
    rate: null, // TCMB tablosundan
    variable: true,
    description: "TCMB avans faiz oranı tablosuna göre dönemsel hesaplama"
  },
  { 
    value: "TICARI_SABIT", 
    label: "Ticari - Sabit Oran", 
    rate: null, // Kullanıcı girer
    variable: false,
    description: "Kullanıcının belirlediği sabit oran"
  },
  // ═══════════════════════════════════════════════════════════════════════════
  // YASAL FAİZ (3095 m.1)
  // Ticari temerrüt faizinden farklıdır!
  // ═══════════════════════════════════════════════════════════════════════════
  { 
    value: "YASAL", 
    label: "Yasal Faiz (değişen oran)", 
    rate: null, // Dönemsel; oran sunucudaki tablodan
    variable: true,
    description: "3095 sayılı Kanun m.1 - Adi alacaklar için, dönemin yasal oranı"
  },
  // ═══════════════════════════════════════════════════════════════════════════
  // MEVDUAT FAİZLERİ (Döviz alacakları için)
  // ═══════════════════════════════════════════════════════════════════════════
  { 
    value: "BANKA_TL", 
    label: "Mevduat Faizi TL (Bankalar)", 
    rate: null, 
    variable: true,
    description: "Bankalarca uygulanan en yüksek mevduat faizi"
  },
  { 
    value: "KAMU_BANKA_TL", 
    label: "Mevduat Faizi TL (Kamu Bankaları)", 
    rate: null, 
    variable: true,
    description: "Kamu bankalarınca uygulanan en yüksek mevduat faizi"
  },
  // ═══════════════════════════════════════════════════════════════════════════
  // AKDİ FAİZ
  // ═══════════════════════════════════════════════════════════════════════════
  { 
    value: "AKDI", 
    label: "Akdi Faiz (Sözleşme)", 
    rate: null, // Kullanıcı girer
    variable: false,
    description: "Sözleşmede belirtilen faiz oranı"
  },
];

// ============================================================================
// INTERFACES
// ============================================================================
interface AlacakKalemi {
  id: string;
  kalemTuru: string;
  toplamTutar: number;
  bakiyeTutar: number;
  currency: string;
  vadeTarihi: string;
  takipOncesiFaiz: string;
  takipSonrasiFaiz: string;
  faizOrani: number | null;
  faizsizGerekce: string;
  hesaplanmisFaiz: boolean;
  aciklama: string;
  // Çek bilgileri
  cekBilgileri?: {
    ibrazTarihi: string;
    duzenlemeYeri: string;
    cekSeriNo: string;
    hesapNo: string;
    bankaVeSube: string;
    cekiImzalayanlar: string;
    // K3-L Faz 2b: çek karşılıksız çıktı mı + tarihi (çek tazminatı yalnız bu bilgiyle hesaplanır)
    karsiliksiz?: boolean;
    karsiliksizTarihi?: string;
  };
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
}

interface IhtiyatiHacizKarari {
  mahkemeAdi: string;
  kararTarihi: string;
  esasNo: string;
  kararNo: string;
  kapsadigiTutar: number;
  teminatVar: boolean;
  teminatTuru: "NAKIT" | "TEMINAT_MEKTUBU" | "";
  teminatTutari: number;
  teminatOrani: number;
  seciliBorclular: number[];
  durum: "DRAFT" | "DECIDED" | "APPLIED" | "LIFTED";
}

interface IhtiyatiHacizMasrafi {
  id: string;
  tur: "HARC" | "POSTA" | "VEKALET" | "TEMINAT" | "YEDIEMIN" | "DIGER";
  aciklama: string;
  tutar: number;
}

interface Props {
  caseType?: string;
  formCode?: string;
  currency?: string;
  takipTuruCode?: string;
  mahiyetKodu?: string; // Wizard'dan gelen mahiyet kodu (FATURA, KIRA, CEK, SENET, vb.)
  documentSource?: "ILAM" | "KAMBIYO" | "SOZLESME" | "VEKALETNAME" | null;
  onItemsChange?: (items: any[]) => void;
  onPrecautionaryChange?: (data: { karar: IhtiyatiHacizKarari | null; masraflar: IhtiyatiHacizMasrafi[] }) => void;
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
import { assertNoMockInProduction } from '@/lib/config/feature-flags';
import { CASE_FORM_SELECTION_REQUIRED_FOR_DOCUMENT_MESSAGE } from '@/lib/case-wizard-form-selection';
import { requiresFixedRate } from '@shared/types';
import { turkeyToday } from "@/lib/turkey-calendar";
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
      data: { estimatedInterest: 0, currentRate: 0, days: 0, interestType: EngineInterestTypeCode.LEGAL_3095 },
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
    faizsizGerekce: takipOncesiFaiz === "YOK" ? prev.faizsizGerekce : "",
  };
};

const islemisFaizEtiketi = (faizTuru: string): string =>
  faizTuru === "YASAL" ? "YASAL" : faizTuru.startsWith("TICARI") ? "TİCARİ" : INTEREST_TYPE_LABELS[faizTuru as InterestTypeCode];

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
  caseCurrency: string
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
  });
};

/**
 * Senkron faiz hesaplama - KALDIRILDI
 * 
 * ⚠️ Bu fonksiyon artık sadece "hesaplanamadı" durumu için placeholder.
 * Gerçek hesaplama için hesaplaFaizFromBackend() kullanın.
 */
const hesaplaFaiz = (
  _tutar: number, 
  _faizTuru: string, 
  _baslangic: string, 
  _bitis: string,
  _sabitOran?: number
): number => {
  // Production'da mock hesaplama yasak
  assertNoMockInProduction('hesaplaFaiz');
  
  // Development'ta bile artık 0 döndürüyoruz - backend kullanılmalı
  console.warn('⚠️ hesaplaFaiz() çağrıldı - backend API kullanılmalı');
  return 0;
};

/**
 * Segmentli faiz hesaplama - KALDIRILDI
 * 
 * ⚠️ Bu fonksiyon artık sadece "hesaplanamadı" durumu için placeholder.
 */
const hesaplaSegmentliFaiz = (
  _tutar: number, 
  _baslangic: string, 
  _bitis: string,
  _oranlar: Array<{ validFrom: string; rate: number }>
): { toplam: number; segmentler: Array<{ baslangic: string; bitis: string; gun: number; oran: number; faiz: number }> } => {
  assertNoMockInProduction('hesaplaSegmentliFaiz');
  console.warn('⚠️ hesaplaSegmentliFaiz() çağrıldı - backend API kullanılmalı');
  return { toplam: 0, segmentler: [] };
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

/**
 * Senkron vekalet ücreti hesaplama - KALDIRILDI
 * 
 * ⚠️ Bu fonksiyon artık sadece "hesaplanamadı" durumu için placeholder.
 * Gerçek hesaplama için feeEngineApi.preview() kullanın.
 */
const hesaplaVekaletUcreti = (_takipTutari: number): number => {
  assertNoMockInProduction('hesaplaVekaletUcreti');
  console.warn('⚠️ hesaplaVekaletUcreti() çağrıldı - backend API kullanılmalı');
  return 0;
};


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
      ibrazTarihi: today,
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
  onPrecautionaryChange,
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
        ({ ...createEmptyKalem(initialItems[0].kalemTuru || getDefaultKalemTuru(), currency), ...initialItems[0] } as AlacakKalemi)
      : createEmptyKalem(getDefaultKalemTuru(), currency),
  );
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
  const [faizSegmentleri, setFaizSegmentleri] = useState<{
    takipOncesi: Array<{ baslangic: string; bitis: string; gun: number; oran: number; faiz: number }>;
    takipSonrasi: Array<{ baslangic: string; bitis: string; gun: number; oran: number; faiz: number }>;
  }>({ takipOncesi: [], takipSonrasi: [] });

  // Zamanaşımı durumu
  const [limitationStatus, setLimitationStatus] = useState<LimitationStatus | null>(null);
  const [checkingLimitation, setCheckingLimitation] = useState(false);

  // Faiz başlangıç tarihi seçimi (ilamsız takipler için)
  // "TAKIP" = Takip tarihi (varsayılan, güvenli), "VADE" = Vade tarihi (riskli ama mümkün)
  const [faizBaslangicTercih, setFaizBaslangicTercih] = useState<"TAKIP" | "VADE">("TAKIP");

  // ═══════════════════════════════════════════════════════════════════════════
  // FAİZ TÜRÜ BELİRLEME STATE'LERİ
  // ═══════════════════════════════════════════════════════════════════════════
  // Ticari iş mi? (kullanıcı override edebilir)
  const [isCommercial, setIsCommercial] = useState<boolean | null>(null);
  // Sözleşmede belirtilen akdi faiz oranı
  const [contractInterestRate, setContractInterestRate] = useState<number | null>(null);
  // Faiz türü belirleme sonucu
  const [interestTypeResult, setInterestTypeResult] = useState<InterestTypeResult | null>(null);

  // PR-i3: ilamYanAlacaklar state KALDIRILDI (nested yan-alacak emekli → standalone fer'i kalemler).

  // Düzenlemeye açılan kalemin faiz seçimi kullanıcınındır; kalem türü değişene kadar varsayılanla ezilmez
  const kayitliFaizTuru = useRef<string | null>(initialItems?.[0]?.takipOncesiFaiz ? kalem.kalemTuru : null);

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
    if (kayitliFaizTuru.current === kalem.kalemTuru) return;
    kayitliFaizTuru.current = null;
    
    // Faiz türünü kalem'e uygula (sadece değiştirilebilir ise veya ilk yüklemede)
    if (config?.canOverrideInterest !== false || kalem.takipOncesiFaiz === config?.faizTuru) {
      setKalem(prev => ({
        ...prev,
        takipOncesiFaiz: result.interestType,
        takipSonrasiFaiz: result.interestType,
      }));
    }
  }, [kalem.kalemTuru, isCommercial, contractInterestRate, documentSource]);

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
          ibrazTarihi: prev.vadeTarihi,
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

  // ÇEK: Vade tarihi değiştiğinde ibraz tarihini güncelle
  // Mantık: Vade tarihi değiştiğinde ibraz tarihini de vade tarihine eşitle
  // (Kullanıcı daha sonra manuel olarak değiştirebilir)
  const prevVadeTarihiRef = useRef(kalem.vadeTarihi);
  const calcGenerationRef = useRef(0);
  const mountedRef = useRef(true);
  const previewCacheRef = useRef(new Map<string, Awaited<ReturnType<typeof api.previewCekFormation>>>());
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    if (kalem.kalemTuru === "CEK" && kalem.cekBilgileri && kalem.vadeTarihi) {
      const vadeTarihi = kalem.vadeTarihi;
      const ibrazTarihi = kalem.cekBilgileri.ibrazTarihi;
      const prevVadeTarihi = prevVadeTarihiRef.current;
      
      // Vade tarihi değiştiyse ibraz tarihini de güncelle
      // VEYA ibraz tarihi yoksa/vade tarihinden küçükse güncelle
      const vadeTarihiDegisti = prevVadeTarihi !== vadeTarihi;
      const ibrazGecersiz = !ibrazTarihi || ibrazTarihi < vadeTarihi;
      
      if (vadeTarihiDegisti || ibrazGecersiz) {
        setKalem(prev => ({
          ...prev,
          cekBilgileri: {
            ...prev.cekBilgileri!,
            ibrazTarihi: vadeTarihi
          }
        }));
      }
      
      // Ref'i güncelle
      prevVadeTarihiRef.current = vadeTarihi;
    }
  }, [kalem.vadeTarihi, kalem.kalemTuru]);

  // İhtiyati Haciz State'leri
  const [hasIhtiyatiHaciz, setHasIhtiyatiHaciz] = useState(false);
  const [ihtiyatiHacizKarari, setIhtiyatiHacizKarari] = useState<IhtiyatiHacizKarari>({
    mahkemeAdi: "",
    kararTarihi: new Date().toISOString().split("T")[0],
    esasNo: "",
    kararNo: "",
    kapsadigiTutar: 0,
    teminatVar: false,
    teminatTuru: "",
    teminatTutari: 0,
    teminatOrani: 15,
    seciliBorclular: [],
    durum: "DRAFT",
  });
  const [ihtiyatiHacizMasraflari, setIhtiyatiHacizMasraflari] = useState<IhtiyatiHacizMasrafi[]>([]);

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
    let komisyon = 0;
    if (config.komisyonOrani > 0) {
      komisyon = kalem.bakiyeTutar * config.komisyonOrani;
      satirlar.push({ key: "komisyon", label: "Komisyon", tutar: komisyon });
    }

    // 5. Takip Öncesi Faiz - BACKEND API KULLANIMI
    const isIlamsizTakip = ["FATURA", "ASIL_ALACAK", "KIRA"].includes(kalem.kalemTuru);
    let takipOncesiFaiz = 0;
    let takipOncesiUnavailable = false;
    let faizHatasi: string | undefined;
    
    // Açılış bağlamında faiz hükmü sunucunun kayıt / onay durumuyla hizalıdır: onay bekleyen ya da faiz durumu
    // belirlenmemiş (yan kalem) faiz HESABA KATILMAZ ve önizleme ucu çağrılmaz. Açılış dışındaki kullanımda değişmez.
    const faizHukmu: OpeningInterestDisposition = acilisBaglami
      ? openingInterestDisposition(kalem, isPrincipalClaimKalemTuru)
      : "HESAPLANIR";
    const faizKapsamDisi = faizHukmu === "HESAPLANIR" ? null : OPENING_INTEREST_DISPOSITION_NOTES[faizHukmu];

    if (isIlamsizTakip && faizBaslangicTercih === "TAKIP") {
      // Takip tarihinden başlat - takip öncesi faiz yok
      takipOncesiFaiz = 0;
    } else if (kalem.takipOncesiFaiz !== "YOK" && !faizKapsamDisi) {
      // Backend API'den faiz hesapla
      const faizBaslangic = kalem.kalemTuru === "CEK" && kalem.cekBilgileri?.ibrazTarihi 
        ? kalem.cekBilgileri.ibrazTarihi 
        : kalem.vadeTarihi;
      
      const result = await hesaplaFaizFromBackend(
        kalem.bakiyeTutar,
        kalem.takipOncesiFaiz,
        faizBaslangic,
        takipTarihi,
        kalem.faizOrani,
        kalem.currency
      );
      
      if (result.success && result.data) {
        takipOncesiFaiz = result.data.estimatedInterest;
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
      satirlar.push({ key: "takip_oncesi_faiz", label: "Takip Öncesi Faiz", tutar: takipOncesiFaiz });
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
      currency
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

    // 8. İhtiyati Haciz Masrafları
    let ihtiyatiHacizToplam = 0;
    if (hasIhtiyatiHaciz && ihtiyatiHacizMasraflari.length > 0) {
      ihtiyatiHacizMasraflari.forEach((masraf, index) => {
        satirlar.push({ key: `ihtiyati_haciz_${index}`, label: masraf.aciklama, tutar: masraf.tutar });
        ihtiyatiHacizToplam += masraf.tutar;
      });
      satirlar.push({ key: "ihtiyati_haciz_toplam", label: "İHTİYATİ HACİZ MASRAFLARI", tutar: ihtiyatiHacizToplam, bold: true, color: "orange" });
    }

    // 9. Tahsil Harçları
    const pesinHarc = masrafResult.success && masrafResult.data ? masrafResult.data.breakdown.pesinHarc : 0;
    const pesinHarcDahilTahsilHarci = (takipTutari + icraMasraflari + ihtiyatiHacizToplam) * 0.0455;
    const pesinHarcHaricTahsilHarci = (takipTutari + icraMasraflari + ihtiyatiHacizToplam - pesinHarc) * 0.0455;
    satirlar.push({ key: "pesin_harc_dahil_tahsil", label: "Peşin Harç Dahil Tahsil Harcı", tutar: pesinHarcDahilTahsilHarci, ...(masrafUnavailable ? { hesaplanamadi: true } : {}) });
    satirlar.push({ key: "pesin_harc_haric_tahsil", label: "Peşin Harç Hariç Tahsil Harcı", tutar: pesinHarcHaricTahsilHarci, ...(masrafUnavailable ? { hesaplanamadi: true } : {}) });

    // 10. Vekalet Ücreti - BACKEND API KULLANIMI
    let vekaletUcreti = 0;
    if (masrafResult.success && masrafResult.data) {
      vekaletUcreti = masrafResult.data.estimatedAttorneyFee;
      satirlar.push({ key: "vekalet_ucreti", label: "Vekalet Ücreti", tutar: vekaletUcreti, bold: true });
    } else if (masrafResult.partial && Number.isFinite(masrafResult.partial.estimatedAttorneyFee)) {
      // Masraf hesaplanamadı (takip türü / tarife / profil) ama vekalet ücreti masrafa bağlı değil: tabandaki gibi hesaplanır.
      // Toplamlar yine eksik kalemle (masraf) TAM gösterilmez.
      vekaletUcreti = masrafResult.partial.estimatedAttorneyFee;
      satirlar.push({ key: "vekalet_ucreti", label: "Vekalet Ücreti", tutar: vekaletUcreti, bold: true });
    } else {
      satirlar.push({ key: "vekalet_ucreti", label: "Vekalet Ücreti (Hesaplanamadı)", tutar: 0, color: "red", bold: true, hesaplanamadi: true });
    }

    // 11. Takip Sonrası Faiz - BACKEND API KULLANIMI
    let takipSonrasiFaiz = 0;
    let takipSonrasiUnavailable = false;
    
    if (kalem.takipSonrasiFaiz !== "YOK" && !faizKapsamDisi) {
      const result = await hesaplaFaizFromBackend(
        kalem.bakiyeTutar,
        kalem.takipSonrasiFaiz,
        takipTarihi,
        hesapTarihi,
        kalem.faizOrani,
        kalem.currency
      );
      
      if (result.success && result.data) {
        takipSonrasiFaiz = result.data.estimatedInterest;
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
    
    // Faiz segmentlerini temizle (artık backend'den segment detayı gelmediği için)
    setFaizSegmentleri({
      takipOncesi: [],
      takipSonrasi: [],
    });

    // 12. Toplam Borç
    const toplamBorc = takipTutari + icraMasraflari + ihtiyatiHacizToplam + vekaletUcreti + takipSonrasiFaiz;
    satirlar.push({ key: "toplam_borc", label: "Toplam Borç Tutarı", tutar: toplamBorc, bold: true, color: "blue", ...(masrafUnavailable || takipOncesiUnavailable || takipSonrasiUnavailable ? { hesaplanamadi: true } : {}) });

    // 13. Son Borç
    const sonBorc = toplamBorc + pesinHarcHaricTahsilHarci;
    satirlar.push({ key: "son_borc", label: "Son Borç Tutarı", tutar: sonBorc, bold: true, color: "green", ...(masrafUnavailable || takipOncesiUnavailable || takipSonrasiUnavailable ? { hesaplanamadi: true } : {}) });

    // 14. Tahsil Oranları
    const tahsilOranlari = [
      { oran: 0, label: "0" },
      { oran: 0.0227, label: "2,27" },
      { oran: 0.0455, label: "4,55" },
      { oran: 0.0910, label: "9,10" },
      { oran: 0.1138, label: "11,38" },
    ];
    tahsilOranlari.forEach((t, index) => {
      const borcTutari = toplamBorc * (1 + t.oran);
      satirlar.push({ key: `tahsil_${index}`, label: `${t.label}`, tutar: borcTutari, color: "gray", ...(masrafUnavailable || takipOncesiUnavailable || takipSonrasiUnavailable ? { hesaplanamadi: true } : {}) });
    });

    // Yeni girdiyle geçersizleşmiş (ya da sökülmüş editöre ait) hesap ekrana da yazılmaz: geç dönen eski hesap, yeni
    // hesabın satırlarını ve para birimi bağlamını ezemez.
    if (!mountedRef.current || generation !== calcGenerationRef.current) return;

    setHesapOzeti(satirlar);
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
        : null,
      faizHesaplanamadi: takipOncesiUnavailable || takipSonrasiUnavailable
        ? { takipOncesi: takipOncesiUnavailable, mesaj: faizHatasi || 'Faiz hesaplanamadı.' }
        : null,
    });
    setIsCalculated(true);

    if (onItemsChange) {
      // PR-i3: ilamYanAlacaklar artık emit EDİLMEZ (nested emekli; standalone fer'i kalemler).
      onItemsChange([{ ...kalem, hesapOzeti: satirlar, cekTazminatOnizleme }]);
    }
  }, [kalem, currency, takipTuruCode, takipTarihi, hesapTarihi, borcluSayisi, hasIhtiyatiHaciz, ihtiyatiHacizMasraflari, checkZorunluAlanlar, onItemsChange, faizBaslangicTercih, caseDebtors, acilisBaglami]);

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
  }, [kalem.bakiyeTutar, kalem.vadeTarihi, kalem.takipOncesiFaiz, kalem.takipSonrasiFaiz, kalem.kalemTuru, hesapTarihi, kalem.cekBilgileri?.cekSeriNo, kalem.cekBilgileri?.bankaVeSube, kalem.cekBilgileri?.ibrazTarihi, kalem.cekBilgileri?.karsiliksiz, kalem.cekBilgileri?.karsiliksizTarihi, faizBaslangicTercih, hesapla]);

  // ZAMANAŞIMI KONTROLÜ - vade tarihi değiştiğinde kontrol et
  useEffect(() => {
    if (!kalem.vadeTarihi) {
      setLimitationStatus(null);
      return;
    }

    const checkLimitation = async () => {
      setCheckingLimitation(true);
      try {
        // Kalem türünden takip türünü belirle
        let caseType = "ILAMSIZ";
        let instrumentType: string | null = null;
        
        if (kalem.kalemTuru === "CEK") {
          caseType = "KAMBIYO";
          instrumentType = "CEK";
        } else if (kalem.kalemTuru === "SENET") {
          caseType = "KAMBIYO";
          instrumentType = "BONO";
        } else if (kalem.kalemTuru === "ILAM") {
          caseType = "ILAMLI";
        } else if (kalem.kalemTuru === "KIRA") {
          caseType = "KIRA";
        } else if (kalem.kalemTuru === "FATURA") {
          caseType = "ILAMSIZ";
        } else if (kalem.kalemTuru === "ASIL_ALACAK") {
          caseType = "GENEL";
        } else if (kalem.kalemTuru === "NAFAKA" || kalem.kalemTuru === "NAFAKA_BIRIKIMIS" || kalem.kalemTuru === "NAFAKA_ISLEYECEK") {
          caseType = "NAFAKA";
        }

        // Request body - sadece tanımlı değerleri gönder
        const requestBody: Record<string, string> = {
          caseType,
          startDate: kalem.vadeTarihi,
        };
        
        // instrumentType sadece kambiyo için gerekli
        if (instrumentType) {
          requestBody.instrumentType = instrumentType;
        }

        console.log('[Zamanaşımı] Kontrol başlatılıyor:', requestBody);

        const response = await api.post<{
          status: LimitationStatus;
          shouldShowModal: boolean;
          modalType: 'YELLOW' | 'RED' | null;
        }>('/limitation-engine/check', requestBody);

        console.log('[Zamanaşımı] API yanıtı:', response.data);

        // response.data doğrudan LimitationCheckResult tipinde
        if (response.data?.status) {
          setLimitationStatus(response.data.status);
          console.log('[Zamanaşımı] Status ayarlandı:', response.data.status.level);
        } else {
          console.warn('[Zamanaşımı] Status bulunamadı:', response.data);
          setLimitationStatus(null);
        }
      } catch (error) {
        console.error('[Zamanaşımı] Kontrol hatası:', error);
        setLimitationStatus(null);
      } finally {
        setCheckingLimitation(false);
      }
    };

    // 300ms debounce
    const timer = setTimeout(checkLimitation, 300);
    return () => clearTimeout(timer);
  }, [kalem.vadeTarihi, kalem.kalemTuru]);

  // Kalem türü değiştiğinde
  const handleKalemTuruChange = (yeniTur: string) => {
    const config = TAKIP_TIPI_CONFIG[yeniTur] || TAKIP_TIPI_CONFIG.ASIL_ALACAK;
    setKalem(prev => ({
      ...prev,
      kalemTuru: yeniTur,
      takipOncesiFaiz: config.faizTuru,
      takipSonrasiFaiz: config.faizTuru,
      cekBilgileri: yeniTur === "CEK" ? {
        ibrazTarihi: prev.vadeTarihi,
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
    masrafHesaplanamadi !== null &&
    ["icra_masraflari", "pesin_harc_dahil_tahsil", "pesin_harc_haric_tahsil"].includes(satir.key) ||
    // Vekalet ücreti yalnız sunucu hiç değer vermediyse (satır işaretli) "hesaplanamadı"; `partial` ile gelen değer yazılır
    (masrafHesaplanamadi !== null && satir.key === "vekalet_ucreti" && satir.hesaplanamadi === true);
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
  const taslakBelgeEngelli = masrafHesaplanamadi !== null || faizHesaplanamadi !== null;
  // Word yalnız takip tutarını kullanır: takip öncesi faiz bilinmiyorsa o da üretilmez
  const taslakWordEngelli = faizHesaplanamadi?.takipOncesi === true;
  const sunucununYazacagiTaraflar = (creditors || []).filter(identityWrittenByServer).map((p) => p.name || 'adsız taraf');
  const maskeliKimlikliTaraflar = [...(creditors || []).filter((p) => !identityWrittenByServer(p)), ...(debtors || [])]
    .filter(hasMaskedIdentity).map((p) => p.name || 'adsız taraf');
  const adresiAcilistaGelecekler = (debtors || []).filter((d) => d.addressNotice && !d.address).map((d) => d.name || 'adsız borçlu');
  const adressizBorclular = (debtors || []).filter((d) => !d.address && !d.addressNotice && !d.noUsableAddress).map((d) => d.name || 'adsız borçlu');
  const kullanilamayanAdresliler = (debtors || []).filter((d) => d.noUsableAddress).map((d) => d.name || 'adsız borçlu');
  const TASLAK_BELGE_ENGEL_MESAJI = faizHesaplanamadi
    ? `Faiz hesaplanamadığı için taslak belge (${taslakWordEngelli ? "Word / PDF / XML" : "PDF / XML"}) üretilemez.`
    : "Masraf hesaplanamadığı için taslak belge (PDF / XML) üretilemez.";
  const tahsilOranlariGecerli = (!paraBirimiKisitli || satirAlani("tahsil_0")?.durum === "GECERLI") && !masrafHesaplanamadi && !faizHesaplanamadi;
  // Tutar yerine "gösterilemez" / "hesaplanamadı" yazılan toplam satırı vurgulu tutar biçimiyle (büyük, renkli) basılmaz
  const toplamSinifi = (key: string, vurgulu: string): string =>
    masrafaBagliToplam(key) || (paraBirimiKisitli && satirAlani(key)?.durum !== "GECERLI") ? "font-medium text-gray-500" : vurgulu;


  // ============================================================================
  // RENDER
  // ============================================================================
  return (
    <div className="min-h-[550px] flex gap-2">
      {/* SOL PANEL - Alacak Kalemi Formu */}
      <div className="flex-1 space-y-1.5">
        {/* Alacak Bilgileri */}
        <div className="border rounded p-2 bg-white">
          <h3 className="font-medium text-xs mb-1.5 flex items-center gap-1">
            <FileText className="h-3 w-3 text-blue-600" />
            Alacak Bilgileri
          </h3>
          
          <div className="grid grid-cols-4 gap-1.5">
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
                {FAIZ_TURU_OPTIONS.map(opt => (
                  <option key={opt.value} value={opt.value}>{opt.label}</option>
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
                {FAIZ_TURU_OPTIONS.map(opt => (
                  <option key={opt.value} value={opt.value}>{opt.label}</option>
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
          {hasSplitInterestSelection(kalem.takipOncesiFaiz, kalem.takipSonrasiFaiz) && (
            <p role="alert" data-testid="faiz-secimi-farkli" className="mt-1 text-[10px] text-amber-800">{SPLIT_INTEREST_MESSAGE}</p>
          )}

          {/* PR-i3: nested İlam yan-alacak girişi KALDIRILDI → yargılama gideri / vekalet ücreti /
              işlemiş faiz artık "Fer'i Alacaklar / Masraflar" dropdown'undan AYRI kalem girilir
              (tek-kaynak; çift-giriş yapısal imkânsız). Eski draft'lar restore'da otomatik göç eder. */}
        </div>

        {/* Çek Bilgileri */}
        {kalem.kalemTuru === "CEK" && kalem.cekBilgileri && (
          <div className="border rounded p-2 bg-white">
            <h3 className="font-medium text-xs mb-1.5 flex items-center gap-1">
              <CreditCard className="h-3 w-3 text-green-600" />
              Çek Bilgileri
            </h3>
            <div className="grid grid-cols-4 gap-1.5">
              <div>
                <label className="block text-[10px] text-gray-500 mb-0.5">İbraz Tarihi *</label>
                <input
                  type="date"
                  value={kalem.cekBilgileri.ibrazTarihi}
                  min={kalem.vadeTarihi} // İbraz tarihi vade tarihinden önce olamaz
                  onChange={(e) => {
                    const yeniIbrazTarihi = e.target.value;
                    // Sadece geçerli bir tarih girildiğinde güncelle (YYYY-MM-DD formatı)
                    if (yeniIbrazTarihi && yeniIbrazTarihi.length === 10) {
                      setKalem(prev => ({
                        ...prev,
                        cekBilgileri: { ...prev.cekBilgileri!, ibrazTarihi: yeniIbrazTarihi }
                      }));
                    }
                  }}
                  onBlur={(e) => {
                    // Blur'da validasyon yap - kullanıcı input'tan çıktığında
                    const yeniIbrazTarihi = e.target.value;
                    if (yeniIbrazTarihi && yeniIbrazTarihi < kalem.vadeTarihi) {
                      alert("İbraz tarihi, keşide (vade) tarihinden önce olamaz!");
                      // Vade tarihine geri döndür
                      setKalem(prev => ({
                        ...prev,
                        cekBilgileri: { ...prev.cekBilgileri!, ibrazTarihi: prev.vadeTarihi }
                      }));
                    }
                  }}
                  className="w-full border rounded px-1.5 py-0.5 text-xs bg-blue-50"
                />
                {kalem.cekBilgileri.ibrazTarihi !== kalem.vadeTarihi && (
                  <p className="text-[8px] text-blue-600 mt-0.5">
                    Faiz ibraz tarihinden hesaplanacak
                  </p>
                )}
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
              <div className="col-span-4">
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
              <p className="col-span-4 text-[10px] text-gray-500">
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
            <div className="grid grid-cols-4 gap-1.5">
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

        {/* İHTİYATİ HACİZ */}
        <div className="border rounded p-2 bg-white">
          <div className="flex items-center justify-between">
            <h3 className="font-medium text-xs flex items-center gap-1">
              <Shield className="h-3 w-3 text-orange-600" />
              İhtiyati Haciz
            </h3>
            <label className="flex items-center gap-1 cursor-pointer">
              <input
                type="checkbox"
                checked={hasIhtiyatiHaciz}
                onChange={(e) => {
                  setHasIhtiyatiHaciz(e.target.checked);
                  if (e.target.checked) {
                    const tumBorclular = debtors.map((_, i) => i);
                    setIhtiyatiHacizKarari(prev => ({ ...prev, seciliBorclular: tumBorclular }));
                  } else {
                    setIhtiyatiHacizMasraflari([]);
                  }
                  if (onPrecautionaryChange) {
                    onPrecautionaryChange({
                      karar: e.target.checked ? ihtiyatiHacizKarari : null,
                      masraflar: e.target.checked ? ihtiyatiHacizMasraflari : [],
                    });
                  }
                }}
                className="w-3 h-3 rounded border-gray-300 text-orange-600"
              />
              <span className="text-[10px] text-gray-500">Bu dosyada ihtiyati haciz kararı var</span>
            </label>
          </div>
          
          {hasIhtiyatiHaciz && (
            <div className="mt-2 pt-2 border-t space-y-1.5">
              <div className="grid grid-cols-5 gap-1.5">
                <div className="col-span-2">
                  <label className="block text-[10px] text-gray-500 mb-0.5">Mahkeme Adı</label>
                  <input
                    type="text"
                    value={ihtiyatiHacizKarari.mahkemeAdi}
                    onChange={(e) => setIhtiyatiHacizKarari(prev => ({ ...prev, mahkemeAdi: e.target.value }))}
                    placeholder="İstanbul 1. Asliye Ticaret Mahkemesi"
                    className="w-full border rounded px-1.5 py-0.5 text-[10px]"
                  />
                </div>
                <div>
                  <label className="block text-[10px] text-gray-500 mb-0.5">Esas No</label>
                  <input
                    type="text"
                    value={ihtiyatiHacizKarari.esasNo}
                    onChange={(e) => setIhtiyatiHacizKarari(prev => ({ ...prev, esasNo: e.target.value }))}
                    placeholder="2025/123 D.İş"
                    className="w-full border rounded px-1.5 py-0.5 text-[10px]"
                  />
                </div>
                <div>
                  <label className="block text-[10px] text-gray-500 mb-0.5">Karar No</label>
                  <input
                    type="text"
                    value={ihtiyatiHacizKarari.kararNo}
                    onChange={(e) => setIhtiyatiHacizKarari(prev => ({ ...prev, kararNo: e.target.value }))}
                    placeholder="2025/456"
                    className="w-full border rounded px-1.5 py-0.5 text-[10px]"
                  />
                </div>
                <div>
                  <label className="block text-[10px] text-gray-500 mb-0.5">Karar Tarihi</label>
                  <input
                    type="date"
                    value={ihtiyatiHacizKarari.kararTarihi}
                    onChange={(e) => setIhtiyatiHacizKarari(prev => ({ ...prev, kararTarihi: e.target.value }))}
                    className="w-full border rounded px-1.5 py-0.5 text-[10px]"
                  />
                </div>
              </div>
              <div className="grid grid-cols-5 gap-1.5">
                <div>
                  <label className="block text-[10px] text-gray-500 mb-0.5">Kapsadığı Tutar</label>
                  <input
                    type="number"
                    step="0.01"
                    value={ihtiyatiHacizKarari.kapsadigiTutar || ""}
                    onChange={(e) => setIhtiyatiHacizKarari(prev => ({ ...prev, kapsadigiTutar: parseFloat(e.target.value) || 0 }))}
                    placeholder="0,00"
                    className="w-full border rounded px-1.5 py-0.5 text-[10px] text-right bg-orange-50"
                  />
                </div>
                <div>
                  <label className="block text-[10px] text-gray-500 mb-0.5">Teminat Türü</label>
                  <select
                    value={ihtiyatiHacizKarari.teminatTuru}
                    onChange={(e) => setIhtiyatiHacizKarari(prev => ({ ...prev, teminatTuru: e.target.value as any, teminatVar: e.target.value !== "" }))}
                    className="w-full border rounded px-1 py-0.5 text-[10px]"
                  >
                    <option value="">Teminat Yok</option>
                    <option value="NAKIT">Nakit</option>
                    <option value="TEMINAT_MEKTUBU">Teminat Mektubu</option>
                  </select>
                </div>
                <div>
                  <label className="block text-[10px] text-gray-500 mb-0.5">Teminat Oranı (%)</label>
                  <input
                    type="number"
                    step="1"
                    value={ihtiyatiHacizKarari.teminatOrani || ""}
                    onChange={(e) => setIhtiyatiHacizKarari(prev => ({ ...prev, teminatOrani: parseFloat(e.target.value) || 0 }))}
                    placeholder="15"
                    disabled={!ihtiyatiHacizKarari.teminatTuru}
                    className="w-full border rounded px-1.5 py-0.5 text-[10px] text-right disabled:bg-gray-100"
                  />
                </div>
                <div>
                  <label className="block text-[10px] text-gray-500 mb-0.5">Teminat Tutarı</label>
                  <input
                    type="number"
                    step="0.01"
                    value={ihtiyatiHacizKarari.teminatTutari || ""}
                    onChange={(e) => setIhtiyatiHacizKarari(prev => ({ ...prev, teminatTutari: parseFloat(e.target.value) || 0 }))}
                    placeholder="0,00"
                    disabled={!ihtiyatiHacizKarari.teminatTuru}
                    className="w-full border rounded px-1.5 py-0.5 text-[10px] text-right disabled:bg-gray-100"
                  />
                </div>
                <div>
                  <label className="block text-[10px] text-gray-500 mb-0.5">
                    Borçlular {debtors.length > 1 && `(${ihtiyatiHacizKarari.seciliBorclular.length}/${debtors.length})`}
                  </label>
                  {debtors.length <= 1 ? (
                    <div className="text-[10px] text-gray-600 py-0.5 px-1.5 bg-gray-50 border rounded">
                      {debtors[0]?.name || "Borçlu"}
                    </div>
                  ) : (
                    <div className="flex flex-wrap gap-1">
                      {debtors.map((borclu, index) => (
                        <label key={index} className="flex items-center gap-0.5 cursor-pointer bg-gray-50 px-1 py-0.5 rounded border text-[9px]">
                          <input
                            type="checkbox"
                            checked={ihtiyatiHacizKarari.seciliBorclular.includes(index)}
                            onChange={(e) => {
                              setIhtiyatiHacizKarari(prev => ({
                                ...prev,
                                seciliBorclular: e.target.checked
                                  ? [...prev.seciliBorclular, index]
                                  : prev.seciliBorclular.filter(i => i !== index)
                              }));
                            }}
                            className="w-2.5 h-2.5 rounded border-gray-300"
                          />
                          <span className="truncate max-w-[60px]" title={borclu.name}>
                            {borclu.name?.split(' ')[0] || `Borçlu ${index + 1}`}
                          </span>
                        </label>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* SAĞ PANEL - Hesap Özeti */}
      <div className="w-72 border-l pl-2 flex flex-col min-h-[520px]">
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
            {/* Hesap Özeti Satırları */}
            <div className="flex-1 space-y-0 pr-1 text-[10px]">
            {hesapOzeti.map((satir) => {
              // Bölüm başlıkları - üst çizgi ve arka plan ile vurgula
              const isTakipTutari = satir.key === "takip_tutari";
              const isIcraMasraflari = satir.key === "icra_masraflari";
              const isIhtiyatiHaciz = satir.key === "ihtiyati_haciz_toplam";
              const isToplamBorc = satir.key === "toplam_borc";
              const isSonBorc = satir.key === "son_borc";
              const isVekaletUcreti = satir.key === "vekalet_ucreti";
              const isTakipSonrasiFaiz = satir.key === "takip_sonrasi_faiz";
              
              const isBolumBasligi = isTakipTutari || isIcraMasraflari || isIhtiyatiHaciz || isVekaletUcreti || isTakipSonrasiFaiz || isToplamBorc || isSonBorc;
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

              // İhtiyati Haciz Toplam - turuncu arka plan
              if (isIhtiyatiHaciz) {
                return (
                  <div
                    key={satir.key}
                    className="flex justify-between py-1 px-1.5 -mx-1.5 mt-1 border-t border-orange-300 bg-orange-50 rounded"
                  >
                    <span className="font-semibold text-orange-700">İHTİYATİ HACİZ MASRAFLARI</span>
                    <span className="font-semibold text-orange-600">{satirTutari(satir)}</span>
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
                    Faiz Dökümü (Segment Detayı)
                  </span>
                  {faizDokumuVisible ? (
                    <ChevronDown className="h-3 w-3" />
                  ) : (
                    <ChevronRight className="h-3 w-3" />
                  )}
                </button>
                
                {faizDokumuVisible && (
                  <div className="mt-1.5 space-y-2">
                    {/* Takip Öncesi Faiz Segmentleri */}
                    {faizSegmentleri.takipOncesi.length > 0 && (
                      <div className="bg-gray-50 rounded p-1.5">
                        <h5 className="text-[9px] font-medium text-gray-600 mb-1">
                          Takip Öncesi Faiz ({faizSegmentleri.takipOncesi.length} dönem)
                        </h5>
                        <div className="space-y-0.5">
                          {faizSegmentleri.takipOncesi.map((seg, idx) => (
                            <div key={idx} className="grid grid-cols-4 gap-1 text-[8px] text-gray-600 bg-white px-1 py-0.5 rounded">
                              <span>{new Date(seg.baslangic).toLocaleDateString('tr-TR')} - {new Date(seg.bitis).toLocaleDateString('tr-TR')}</span>
                              <span className="text-center">{seg.gun} gün</span>
                              <span className="text-center text-blue-600">%{seg.oran.toFixed(2)}</span>
                              <span className="text-right font-medium">{formatCurrency(seg.faiz, kalem.currency)}</span>
                            </div>
                          ))}
                          <div className="flex justify-between text-[9px] font-medium text-gray-700 pt-0.5 border-t mt-0.5">
                            <span>Toplam:</span>
                            <span>{formatCurrency(faizSegmentleri.takipOncesi.reduce((t, s) => t + s.faiz, 0), kalem.currency)}</span>
                          </div>
                        </div>
                      </div>
                    )}
                    
                    {/* Takip Sonrası Faiz Segmentleri */}
                    {faizSegmentleri.takipSonrasi.length > 0 && (
                      <div className="bg-green-50 rounded p-1.5">
                        <h5 className="text-[9px] font-medium text-green-700 mb-1">
                          Takip Sonrası Faiz ({faizSegmentleri.takipSonrasi.length} dönem)
                        </h5>
                        <div className="space-y-0.5">
                          {faizSegmentleri.takipSonrasi.map((seg, idx) => (
                            <div key={idx} className="grid grid-cols-4 gap-1 text-[8px] text-gray-600 bg-white px-1 py-0.5 rounded">
                              <span>{new Date(seg.baslangic).toLocaleDateString('tr-TR')} - {new Date(seg.bitis).toLocaleDateString('tr-TR')}</span>
                              <span className="text-center">{seg.gun} gün</span>
                              <span className="text-center text-green-600">%{seg.oran.toFixed(2)}</span>
                              <span className="text-right font-medium">{formatCurrency(seg.faiz, kalem.currency)}</span>
                            </div>
                          ))}
                          <div className="flex justify-between text-[9px] font-medium text-green-800 pt-0.5 border-t mt-0.5">
                            <span>Toplam:</span>
                            <span>{formatCurrency(faizSegmentleri.takipSonrasi.reduce((t, s) => t + s.faiz, 0), kalem.currency)}</span>
                          </div>
                        </div>
                      </div>
                    )}
                    
                    <p className="text-[8px] text-gray-400 italic">
                      * Bu döküm frontend preview hesaplamasıdır. Kesin hesaplama için backend API kullanılır.
                    </p>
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
                  Kimlik / vergi numarasını sunucu yazar: {sunucununYazacagiTaraflar.join(', ')}. Bu müvekkilin bir dosyasında
                  görevli değilseniz numara boş kalır ve belgede nedeni yazar.
                </p>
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
                    onClick={async () => {
                      // Takip formu seçilmeden taslak belge üretilmez (önceden sessizce 'ILAMSIZ' gönderiliyordu)
                      if (!_caseType) {
                        alert(CASE_FORM_SELECTION_REQUIRED_FOR_DOCUMENT_MESSAGE);
                        return;
                      }
                      try {
                        // Ortak kimlik doğrulama: "Beni hatırla" açık (localStorage) ve kapalı (sessionStorage) oturum
                        if (!api.getToken()) {
                          alert('Oturum süresi dolmuş. Lütfen tekrar giriş yapın.');
                          return;
                        }
                        
                        // Creditors verisini düzgün formatla - type'a göre TC veya VKN
                        const formattedCreditors = (creditors || []).map((c: any) => {
                          const isCompany = isCorporateParty(c.type);
                          return {
                            type: isCompany ? 'COMPANY' : 'INDIVIDUAL',
                            name: isCompany 
                              ? (c.companyName || c.name || c.displayName || '')
                              : (`${c.firstName || ''} ${c.lastName || ''}`.trim() || c.name || ''),
                            // Şahıs için TC, Kurum için VKN
                            ...draftPartyIdentity(c),
                            address: c.address || '',
                            city: c.city || '',
                            district: c.district || '',
                          };
                        });
                        
                        // Lawyers verisini düzgün formatla
                        const formattedLawyers = (lawyers || []).map((l: any) => ({
                          name: l.name || `${l.firstName || ''} ${l.lastName || ''}`.trim(),
                          barNumber: l.barNumber || l.baroSicilNo || '',
                          barCity: l.barCity || l.baroIl || '',
                          address: l.address || '',
                          phone: l.phone || '',
                          fax: l.fax || '',
                          bankName: l.bankName || '',
                          branchName: l.branchName || '',
                          iban: l.iban || '',
                        }));
                        
                        // Debtors verisini düzgün formatla - type'a göre TC veya VKN
                        const formattedDebtors = (debtors || []).map((d: any) => {
                          const isCompany = isCorporateParty(d.type);
                          return {
                            type: isCompany ? 'COMPANY' : 'INDIVIDUAL',
                            name: isCompany 
                              ? (d.companyName || d.name || d.displayName || '')
                              : (`${d.firstName || ''} ${d.lastName || ''}`.trim() || d.name || ''),
                            // Şahıs için TC, Kurum için VKN
                            ...draftPartyIdentity(d),
                            address: d.address || d.addressNotice || '',
                            city: d.city || '',
                            district: d.district || '',
                            role: d.role || 'Borçlu',
                          };
                        });
                        
                        // HesapOzeti'nden claimItems oluştur
                        const claimItems: any[] = [];
                        
                        // Asıl alacak
                        const asilAlacak = hesapOzeti.find(h => h.key === 'asil_alacak');
                        if (asilAlacak && asilAlacak.tutar > 0) {
                          const kalemLabel = kalem.kalemTuru === 'CEK' ? 'Çek alacağı' : 
                                            kalem.kalemTuru === 'SENET' ? 'Senet alacağı' : 
                                            kalem.kalemTuru === 'KIRA' ? 'Kira alacağı' :
                                            kalem.kalemTuru === 'FATURA' ? 'Fatura alacağı' :
                                            kalem.kalemTuru === 'ILAM' ? 'İlam alacağı' :
                                            kalem.aciklama || 'Asıl Alacak';
                          claimItems.push({
                            type: 'PRINCIPAL',
                            description: kalemLabel,
                            amount: asilAlacak.tutar,
                            currency: kalem.currency || 'TRY',
                            dueDate: kalem.vadeTarihi,
                          });
                        }
                        
                        // Takip öncesi faiz
                        const takipOncesiFaiz = hesapOzeti.find(h => h.key === 'takip_oncesi_faiz');
                        if (takipOncesiFaiz && takipOncesiFaiz.tutar > 0) {
                          claimItems.push({
                            type: 'INTEREST',
                            description: `İşlemiş Faiz (${islemisFaizEtiketi(kalem.takipOncesiFaiz)})`,
                            amount: takipOncesiFaiz.tutar,
                            currency: kalem.currency || 'TRY',
                          });
                        }
                        
                        // K3-L Faz 2b: çek tazminatı satırı istemciden GÖNDERİLMEZ. Sunucu, aşağıdaki `cekFormationPreview`
                        // girdisinden (çek + borçlu rolleri) tutarı kendisi hesaplar ve belgede TASLAK olarak gösterir.
                        
                        // Komisyon - çek ve senet için
                        const komisyon = hesapOzeti.find(h => h.key === 'komisyon');
                        if (komisyon && komisyon.tutar > 0) {
                          claimItems.push({
                            type: 'COMMISSION',
                            description: 'Komisyon alacağı',
                            amount: komisyon.tutar,
                            currency: kalem.currency || 'TRY',
                            dueDate: kalem.vadeTarihi,
                          });
                        }
                        
                        // İlamlı takip yan alacakları
                        if (kalem.kalemTuru === 'ILAM') {
                          hesapOzeti.filter(h => h.key.startsWith('yan_alacak_')).forEach(yan => {
                            if (yan.tutar > 0) {
                              claimItems.push({
                                type: 'EXPENSE',
                                description: yan.label,
                                amount: yan.tutar,
                                currency: kalem.currency || 'TRY',
                              });
                            }
                          });
                        }
                        
                        // Toplam
                        const takipTutari = hesapOzeti.find(h => h.key === 'takip_tutari');
                        const totalAmount = takipTutari?.tutar || claimItems.reduce((sum, item) => sum + item.amount, 0);
                        
                        const templateData = {
                          fileNumber: fileNumber || '',
                          filingDate: takipTarihi,
                          executionOffice: executionOffice || { name: '', city: '' },
                          creditors: formattedCreditors,
                          lawyers: formattedLawyers,
                          debtors: formattedDebtors,
                          claimItems: claimItems,
                          totals: {
                            principal: asilAlacak?.tutar || kalem.bakiyeTutar || 0,
                            interest: takipOncesiFaiz?.tutar || 0,
                            fees: komisyon?.tutar || 0,
                            total: totalAmount,
                            currency: kalem.currency || 'TRY',
                          },
                          interestInfo: taslakFaizBilgisi(kalem),
                          caseType: _caseType,
                          subCategory: kalem.kalemTuru || 'GENEL',
                          executionPath: 'HACIZ',
                          // Tazminat girdisi belgedeki asıl alacak satırıyla AYNI tutardan (bayat hesap özetiyle tutarsızlık olmasın)
                          ...(kalem.kalemTuru === 'CEK'
                            ? { cekFormationPreview: buildCekPreviewRequest({ ...kalem, bakiyeTutar: asilAlacak?.tutar || kalem.bakiyeTutar || 0 }, caseDebtors) }
                            : {}),
                        };
                        
                        const blob = await api.downloadTakipTalebiWord(templateData);
                        const url = URL.createObjectURL(blob);
                        const a = document.createElement('a');
                        a.href = url;
                        a.download = `takip-talebi-${fileNumber || 'belge'}.docx`;
                        a.click();
                        URL.revokeObjectURL(url);
                      } catch (err: any) {
                        console.error('Word indirme hatası:', err);
                        alert(`Word dosyası oluşturulamadı: ${err.message}`);
                      }
                    }}
                    disabled={taslakWordEngelli}
                    title={taslakWordEngelli ? TASLAK_BELGE_ENGEL_MESAJI : undefined}
                    className="flex-1 flex items-center justify-center gap-1 px-2 py-1.5 bg-blue-600 text-white rounded hover:bg-blue-700 text-[10px] disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    <FileText className="h-3 w-3" />
                    Word
                  </button>
                  <button
                    type="button"
                    onClick={async () => {
                      // Takip formu seçilmeden taslak belge üretilmez (önceden sessizce 'ILAMSIZ' gönderiliyordu)
                      if (!_caseType) {
                        alert(CASE_FORM_SELECTION_REQUIRED_FOR_DOCUMENT_MESSAGE);
                        return;
                      }
                      try {
                        // Ortak kimlik doğrulama: "Beni hatırla" açık (localStorage) ve kapalı (sessionStorage) oturum
                        if (!api.getToken()) {
                          alert('Oturum süresi dolmuş. Lütfen tekrar giriş yapın.');
                          return;
                        }
                        
                        // Creditors verisini düzgün formatla
                        const formattedCreditors = (creditors || []).map((c: any) => ({
                          type: c.type || 'COMPANY',
                          name: c.companyName || c.name || c.displayName || '',
                          ...draftPartyIdentity(c),
                          address: c.address || '',
                          city: c.city || '',
                          district: c.district || '',
                        }));
                        
                        // Lawyers verisini düzgün formatla
                        const formattedLawyers = (lawyers || []).map((l: any) => ({
                          name: l.name || `${l.firstName || ''} ${l.lastName || ''}`.trim(),
                          barNumber: l.barNumber || l.baroSicilNo || '',
                          barCity: l.barCity || l.baroIl || '',
                          address: l.address || '',
                          phone: l.phone || '',
                          fax: l.fax || '',
                          bankName: l.bankName || '',
                          branchName: l.branchName || '',
                          iban: l.iban || '',
                        }));
                        
                        // Debtors verisini düzgün formatla
                        const formattedDebtors = (debtors || []).map((d: any) => ({
                          type: d.type || 'COMPANY',
                          name: d.companyName || d.name || d.displayName || `${d.firstName || ''} ${d.lastName || ''}`.trim(),
                          ...draftPartyIdentity(d),
                          address: d.address || d.addressNotice || '',
                          city: d.city || '',
                          district: d.district || '',
                          role: d.role || 'Borçlu',
                        }));
                        
                        const templateData = {
                          fileNumber: fileNumber || '',
                          filingDate: takipTarihi,
                          executionOffice: executionOffice || { name: '', city: '' },
                          creditors: formattedCreditors,
                          lawyers: formattedLawyers,
                          debtors: formattedDebtors,
                          claimItems: [{
                            type: kalem.kalemTuru || 'PRINCIPAL',
                            description: kalem.aciklama || 'Asıl Alacak',
                            amount: kalem.bakiyeTutar || 0,
                            currency: kalem.currency || 'TRY',
                            dueDate: kalem.vadeTarihi,
                          }],
                          totals: {
                            principal: kalem.bakiyeTutar || 0,
                            interest: hesapOzeti.find(h => h.key === 'takip_oncesi_faiz')?.tutar || 0,
                            fees: hesapOzeti.find(h => h.key === 'icra_masraflari')?.tutar || 0,
                            total: hesapOzeti.find(h => h.key === 'son_borc')?.tutar || 0,
                            currency: kalem.currency || 'TRY',
                          },
                          interestInfo: taslakFaizBilgisi(kalem),
                          caseType: _caseType,
                          subCategory: kalem.kalemTuru || 'GENEL',
                          executionPath: 'HACIZ',
                          ...(kalem.kalemTuru === 'CEK' ? { cekFormationPreview: buildCekPreviewRequest(kalem, caseDebtors) } : {}),
                        };
                        
                        const blob = await api.downloadTakipTalebiPdf(templateData);
                        const url = URL.createObjectURL(blob);
                        const a = document.createElement('a');
                        a.href = url;
                        a.download = `takip-talebi-${fileNumber || 'belge'}.pdf`;
                        a.click();
                        URL.revokeObjectURL(url);
                      } catch (err: any) {
                        console.error('PDF indirme hatası:', err);
                        alert(`PDF dosyası oluşturulamadı: ${err.message}`);
                      }
                    }}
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
                    onClick={async () => {
                      // Takip formu seçilmeden taslak belge üretilmez (önceden sessizce 'ILAMSIZ' gönderiliyordu)
                      if (!_caseType) {
                        alert(CASE_FORM_SELECTION_REQUIRED_FOR_DOCUMENT_MESSAGE);
                        return;
                      }
                      try {
                        // Ortak kimlik doğrulama: "Beni hatırla" açık (localStorage) ve kapalı (sessionStorage) oturum
                        if (!api.getToken()) {
                          alert('Oturum süresi dolmuş. Lütfen tekrar giriş yapın.');
                          return;
                        }
                        
                        // Creditors verisini düzgün formatla
                        const formattedCreditors = (creditors || []).map((c: any) => ({
                          type: c.type || 'COMPANY',
                          name: c.companyName || c.name || c.displayName || '',
                          ...draftPartyIdentity(c),
                          address: c.address || '',
                          city: c.city || '',
                          district: c.district || '',
                        }));
                        
                        // Lawyers verisini düzgün formatla
                        const formattedLawyers = (lawyers || []).map((l: any) => ({
                          name: l.name || `${l.firstName || ''} ${l.lastName || ''}`.trim(),
                          barNumber: l.barNumber || l.baroSicilNo || '',
                          barCity: l.barCity || l.baroIl || '',
                          address: l.address || '',
                          phone: l.phone || '',
                          fax: l.fax || '',
                          bankName: l.bankName || '',
                          branchName: l.branchName || '',
                          iban: l.iban || '',
                        }));
                        
                        // Debtors verisini düzgün formatla
                        const formattedDebtors = (debtors || []).map((d: any) => ({
                          type: d.type || 'COMPANY',
                          name: d.companyName || d.name || d.displayName || `${d.firstName || ''} ${d.lastName || ''}`.trim(),
                          ...draftPartyIdentity(d),
                          address: d.address || '',
                          city: d.city || '',
                          district: d.district || '',
                          role: d.role || 'Borçlu',
                        }));
                        
                        const templateData = {
                          fileNumber: fileNumber || '',
                          filingDate: takipTarihi,
                          executionOffice: executionOffice || { name: '', city: '' },
                          creditors: formattedCreditors,
                          lawyers: formattedLawyers,
                          debtors: formattedDebtors,
                          claimItems: [{
                            type: kalem.kalemTuru || 'PRINCIPAL',
                            description: kalem.aciklama || 'Asıl Alacak',
                            amount: kalem.bakiyeTutar || 0,
                            currency: kalem.currency || 'TRY',
                            dueDate: kalem.vadeTarihi,
                          }],
                          totals: {
                            principal: kalem.bakiyeTutar || 0,
                            interest: hesapOzeti.find(h => h.key === 'takip_oncesi_faiz')?.tutar || 0,
                            fees: hesapOzeti.find(h => h.key === 'icra_masraflari')?.tutar || 0,
                            total: hesapOzeti.find(h => h.key === 'son_borc')?.tutar || 0,
                            currency: kalem.currency || 'TRY',
                          },
                          interestInfo: taslakFaizBilgisi(kalem),
                          caseType: _caseType,
                          subCategory: kalem.kalemTuru || 'GENEL',
                          executionPath: 'HACIZ',
                        };
                        
                        
                        const blob = await api.downloadTakipTalebiXml(templateData);
                        const url = URL.createObjectURL(blob);
                        const a = document.createElement('a');
                        a.href = url;
                        a.download = `takip-talebi-${fileNumber || 'belge'}.xml`;
                        a.click();
                        URL.revokeObjectURL(url);
                      } catch (err: any) {
                        console.error('XML indirme hatası:', err);
                        alert(`XML dosyası oluşturulamadı: ${err.message}`);
                      }
                    }}
                    disabled={taslakBelgeEngelli}
                    title={taslakBelgeEngelli ? TASLAK_BELGE_ENGEL_MESAJI : undefined}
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

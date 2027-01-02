import { BadRequestException, ForbiddenException, HttpException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { createHash } from 'crypto';
import { AuditService } from '../audit/audit.service';
import {
  DRAFT_DOCUMENT_NOTICE,
  DRAFT_EXCLUDED_PENALTY_NOTICE,
  formatLawyerTitled,
  getDebtorRoleLabelFromEnum,
  isTemplateEligibleClaimItem,
  isInterestClaimType,
  NO_ACTIVE_CLAIM_CODE,
  NO_ACTIVE_CLAIM_DOCUMENT_MESSAGE,
  NO_CLAIM_CODE,
  NO_CLAIM_DOCUMENT_MESSAGE,
  normalizeClientTemplateData,
  orderLawyersForSignature,
  resolveProceedingSelectionFromLabels,
  TAKIP_TALEBI_TEMPLATE_BY_KIND,
  type ProceedingKind,
  type ProceedingSelection,
  type ServerDraftPenalty,
  templateTotalsBucket,
} from './template-case-classification';
import {
  buildTemplateTotalsCurrencyStatus,
  templateTotalsCurrencyRejection,
} from './template-totals-currency';
import {
  casePledgeInfo,
  assertCaseDocumentRequirements,
  documentKindUnclearError,
  requiresCourtInfo,
  resolveCourtInfo,
  type CaseDocumentType,
  type CourtInfo,
  draftPaymentOrderSource,
} from './case-document-requirements';
import { executionOrderNoticeText, pledgeExecutionOrderNoticeText, type OfficialTextKey } from './official-notice-texts';
import { mortgageDeedNature, readPledgeRows, type PledgeInfo } from '../case-collateral/pledge-record';
import { executionPathLabel, filingExecutionPath, isCambioBankruptcy, isSpecialPaymentOrderPath, PAYMENT_ORDER_FORM_NUMBERS, paymentOrderNoticeText, pledgePathOf, resolveExecutionOrderPath, resolvePaymentOrderPath, SPECIAL_PATH_TITLES, type ExecutionOrderPath, type PaymentOrderPath, type SpecialPaymentOrderPath } from './payment-order-notice';
import { hasPendingInterestDeclaration } from './case-output-boundary';
import {
  interestRateUnverifiedError,
  interestDeclarationPendingError,
  hasInterestOnlyInDues,
  interestOutsideError,
  interestUndecidedError,
  declinesInterest,
  isInterestDemanded,
  itemDemandsInterest,
  printsInterestDemand,
  undecidedInterestLabels,
  withoutInterestDemand,
  type DocumentFormat,
  type InterestDemandItem,
} from './interest-rate-gate';
import { DISPUTE_DIFFERENCE_CODE, disputeMessage, TakipUyapDisputeService } from './takip-uyap-dispute.service';
import { assertInterestCodesVerified, isUyapFileFormat, unverifiedInterestCodes } from './interest-code-gate';
import { mixedInterestPendingError, mixedInterestPendingMessage, mixedInterestUyapStop, splitInterestDemand, withSplitInterestSentence, type SplitInterestDemand } from './split-interest-sentence';
import { printableText, structuredClaimOf, withPrintableText } from './structured-output';
import { uyapFileNotAvailableError } from '../uyap/uyap-file-gate';
import { assertDraftPenaltyWritten, assertPenaltyHeirsClear, hasCheckPenaltyItem, needsPenaltyNote, penaltyLiability, penaltyUyapFormatError } from './kambiyo-text-gate';
import { assertClaimFullyWritten, findUnwrittenClaim, type UnwrittenClaim } from './unwritten-dues';
import { interestDay, takipTalebiItems, type InterestDifference, type ItemDemand, type TakipTalebiInterestClaim } from './takip-talebi-interest-parity';
import { interestAmountsVerified } from './verified-interest-rate';
import { previewCekFormation, type CekFormationPreviewInput } from '../claim-item/formation-cek/cek-formation-preview';
import { amountInWords } from './amount-in-words';
import { companyAccusedWarning, companyDrawerComplaint, complaintCheckProblems, pickComplaintCheck } from './check-complaint-gate';
import { BLANK_EXECUTION_NUMBER, checkDrawerIndex, debtorIdentityColumns, draftEstateError, estateHeirsOf, estateUyapFormatError, pickPetitionDebtors, executionOfficeAccount, executionOfficeTitle, fullAddressLine, MISSING_LAWYER, practisingCaseLawyers } from './document-party';
import { effectiveDebtorAddress } from '../debtor/address-verification-basis';
import { PrismaService } from '../../prisma/prisma.service';
import { addressRows } from '@/common/f03-read-fields';
import { claimItemsOfDebtors, claimsInterestBeforeFiling, filingClaimsOf, filingInterestLines, filingInterestOf, readFilingSelection, type FilingInterestLine } from './filing-claims';
import { toISO } from '../interest-engine/orchestration/claim-item-input';
import { assertDescribedPeriodMatches, withRecordedInterestPeriod } from './recorded-interest-period';
import type { PrintedClaimAmounts } from './payment-order-parity';
import { assertNoInterestOnInterest, DRAFT_ACCRUED_INTEREST_NOTICE } from './accrued-interest';
import { PREVIEW_NOTICE, previewWordHeader, withPdfPreviewMark, withWordWatermark } from './approval-preview';
import { DOCUMENT_TEXTS, DOCUMENT_TEXT_KEYS, documentTextDigest, type DocumentTextKey } from './document-text-registry';
import { printedUnderApproval, readApprovedTexts } from './document-text-approval';
import { comparedDemands, demandItemOf, filedInterestText, filingRows, interestLinesOf, withFiledInterest } from './filing-interest-text';
import { noPendingTextError, pendingTexts, textPendingError } from './interest-text-plan';
import { assertEarlyStartConfirmed, assertFilingOutput, assertNoFxInterestBeforeFiling, assertUyapFormatCarriesInterest, assertWrittenRatesMatchTable, engineStopError, readFilingEngine, SEE_ACCOUNT_SUMMARY, unledgeredCollectionStop, withoutHiddenFxAmounts } from './filing-output-gates';
import { DRAFT_FX_NOTICE, fxClaimLines, isForeignCurrency, type FxClaimOutput } from './fx-claim-output';
import { keepDocumentCalculation } from './document-calculation-record';
import { filingRequestOf, type FilingRequest } from './filing-request';
import { assertMatchesLastFilingRequest, FILING_REQUEST_CHANGED_CODE, filingBasisOf } from './last-filing-request';
import { CaseBalanceService } from '../interest-engine/orchestration/case-balance.service';
import { CalculationRecordService } from '../interest-engine/calculation-record/calculation-record.service';
import { addDays } from '../interest-engine/segments/day-count-calculator';
import { InterestRateUnavailableError, stopWithoutRate } from '../interest-engine/rates/interest-rate-unavailable';
import { RateProviderService } from '../interest-engine/rates/rate-provider.service';
import type { InterestTypeCode } from '../interest-engine/types/domain.types';
import {
  draftInterestResolution,
  INTEREST_NOT_RESOLVED,
  claimedInterestStart,
  interestClause,
  interestStatement,
  resolveTemplateInterest,
  type TemplateInterestInfo,
  itemDemandsWritable,
  type ItemInterestDemand,
} from './template-interest-info';
import { resolveClientAddress } from '../client/client-address-resolver';
import { effectiveClientIdentityColumns } from '../client/client-effective-identity';
import { protectCaseDocumentClients, xmlCommentText, type CaseDocumentIdentityAccess } from '../client/client-document-identity';
import type { TDocumentDefinitions } from 'pdfmake/interfaces';
import { getTemplatePdfFonts, TEMPLATE_PDF_FONT } from './template-pdf-fonts';
import { buildGridLine } from './template-pdf-text-grid';
import { Document, Packer, Paragraph, TextRun, AlignmentType, HeadingLevel, Table, TableRow, TableCell, WidthType, BorderStyle } from 'docx';
import { documentedPresentmentDate } from '../../common/presentment-day';
import { toTurkeyCalendarDay, turkeyToday } from '../../common/turkey-calendar';
import { tryMapInterestTypeString } from '../interest-engine/mapping/interest-type-bridge';
import { EXPECTED_LEGACY_MIRROR } from '../uyap/numeric-interest-projection.adapter';

/** Faiz istenmeyen dosya: tür ve oran belgeye taşınmaz. */
const NO_INTEREST_DEMAND: TemplateData['interestInfo'] = { type: 'YOK', description: '', variableRate: false, accrual: 'NO_INTEREST', demanded: false };

/** Kayıtlı şablonun metninde bulunan nafaka alanları. */
export type PrintedNafaka = { readonly monthly: boolean; readonly start: boolean };

/**
 * `getCaseData()` verisinin kullanımı. Nesne: takip belgesi (zorunlu bilgi, faiz, kod ve fark kapıları uygulanır). 'PETITION': dava
 * dilekçesi (TL toplam kapısı; faiz aranmaz). 'CASE': takip talebinin istediği faiz, belge üretmeden (UYAP karşılaştırması); oran
 * yoksa durmaz, oranı boş döner. Verilmezse yalnız dosya bilgisi: faiz çözülmez.
 */
type CaseDataPurpose = {
  readonly type: CaseDocumentType;
  readonly format: DocumentFormat;
  readonly actorUserId?: string;
  /** Yalnız talep cümlesi okunur: hesap kaydını belgeyi üreten çağıran bir kez saklar. */
  readonly demandOnly?: boolean;
  /** Onay bekleyen metnin ön izlemesi: metin onayı aranmaz, hesap kaydı ve kimlik erişimi oluşmaz; öteki bütün kapılar geçerlidir. */
  readonly preview?: boolean;
  /**
   * Kayıtlı takip talebi şablonunun isteğini `readFilingRequest()` okur; belge verisine girmez. Şablon ilam, kira ve rehin bilgisini basmaz ve
   * onlar eksikken de üretilir: o kapılar burada aranmaz, istek eksik bilgiyle de saklanır.
   */
  readonly onRequest?: (request: FilingRequest) => void;
  /** Kayıtlı şablonun bastığı nafaka alanları; dosyanın kendi belgeleri aylık tutarı basmaz. */
  readonly nafaka?: PrintedNafaka;
} | 'PETITION' | 'CASE';

/** Şablon metnindeki faiz yerleri (interestClause / interestStatement). */
const CLAUSE_MARK = /\{\{interestInfo\.clause\}\}/g;
const STATEMENT_MARK = /\{\{interestInfo\.statement\}\}/g;
/** Metin şablonlarında toplam satırı; dövizli dosyanın Türk Lirası karşılığı bunun altına yazılır. */
const TOTAL_LINE = /^((?:\+-+\n|TOPLAM +: )\{\{totals\.total\}\} \{\{totals\.currency\}\})(?=\{\{pledge\.lines\}\}$|$)/gm;
const FX_MARK = '{{fxClaim.lines}}';
/** Rehin satırlarının yeri: ödeme / icra emrinde bu işaret, takip talebinde 5. maddenin başlığı. */
const PLEDGE_MARK = '{{pledge.lines}}';
const PLEDGE_HEADING = /^(5-Taşınır rehni [^\n]*:)\n/m;
/** Ödeme emrinde takip talebinin faiz isteği; faiz istenmiyorsa üstündeki boş satırla birlikte çıkar. */
const DEMAND_LINE = '\n\n{{claimDemand}}';
/** `withoutInterestDemand()` bu kalıbı metinden bütünüyle çıkarır; belgeye yazılmaz. */
const REMOVED_CLAUSE = ' ve takip tarihinden itibaren asıl alacağa işleyecek () faizi';

/** Faiz kaydı kendi içinde çelişkiliyse (ör. "faiz işlemez" satırında faiz türü yazılı) istek sessizce düşmez, belge durur. */
export const INTEREST_CONTRADICTORY_CODE = 'FAIZ_KAYDI_CELISKILI';
export const INTEREST_CONTRADICTORY_MESSAGE =
  'Dosyadaki bir alacağın faiz kaydı çelişkili: faiz isteği var ama kalem "faiz işlemez" görünüyor ya da tersi. Belge üretilmedi. Alacak kaleminde faiz durumunu ve faiz türünü düzeltip yeniden deneyin.';

/** Merkezi belge ucunun üretmediği biçim (UDF dahil) istendi. */
const unknownDocumentFormatError = () => new BadRequestException('Bu belge biçimi verilmiyor. Belgeyi PDF, Word (docx) ya da XML biçiminde alın.');

/** Fark kapısı dosya düzeyinde tek tür, tek oran ve tek başlangıç karşılaştırır; ayrı ayrı istenen faiz tahminle eşlenmez. */
export const INTEREST_NOT_COMPARABLE_CODE = 'FARKLI_FAIZLER_KARSILASTIRILAMIYOR';
export const INTEREST_NOT_COMPARABLE_MESSAGE =
  'Dosyada alacak kalemlerine hem farklı faiz oranı hem farklı başlangıç günü isteniyor ve tutarlar kalemleri birbirinden ayırmıyor. Takip talebinin cümlesi hangi günün hangi orana ait olduğunu yazamadığı için takip talebi, ödeme emri ve UYAP dosyası üretilmedi. Kalemleri ayrı tutarlarla yazın.';

// pdfmake için dinamik import kullanacağız
let PdfPrinter: any = null;
async function getPdfPrinter() {
  if (!PdfPrinter) {
    const pdfmake = await import('pdfmake');
    PdfPrinter = pdfmake.default || pdfmake;
  }
  return PdfPrinter;
}

/**
 * Faz 1 (A1) — CaseInstrument.endorsers (Json) → şablon için ciranta İSİM listesi (string[]).
 * Geriye-uyumlu: yeni InstrumentChain {nodes} şekli → ENDORSER node isimleri; eski string[] veya
 * [{name}] (legacy) → isimler; null/boş/tanınmayan → []. Davranış-nötr: kolon boşsa eskisi gibi [].
 *
 * Çağrıldığı yerler:
 * - TemplateEngineService (instrumentInfo.endorsers kurulumu) → belge üretimi.
 * - template-engine-endorsers-compat.spec.ts → birim test.
 */
export function extractEndorserNames(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    // Legacy: string[] veya [{name,...}] → isimler.
    return raw
      .map((x) =>
        typeof x === 'string'
          ? x
          : x && typeof x === 'object' && typeof (x as { name?: unknown }).name === 'string'
            ? (x as { name: string }).name
            : null,
      )
      .filter((x): x is string => !!x);
  }
  if (raw && typeof raw === 'object' && Array.isArray((raw as { nodes?: unknown }).nodes)) {
    // Yeni InstrumentChain: yalnız ENDORSER node isimleri (DRAWER/AVALIST hariç).
    return (raw as { nodes: unknown[] }).nodes
      .filter(
        (n): n is { role: string; party: { name: string } } =>
          !!n &&
          typeof n === 'object' &&
          (n as { role?: unknown }).role === 'ENDORSER' &&
          typeof (n as { party?: { name?: unknown } }).party?.name === 'string',
      )
      .map((n) => n.party.name);
  }
  return [];
}

export interface TemplateInstrumentInfo {
  id?: string;                  // Dosyadaki evrak kaydı (taslakta yok)
  type: 'CEK' | 'SENET' | 'BONO' | 'POLICE';
  serialNo?: string;            // Çek seri numarası
  instrumentNo?: string;        // Çek/Senet numarası
  issueDate?: string;           // Keşide/Düzenleme tarihi
  dueDate?: string;             // Vade tarihi
  presentationDate?: string;    // İbraz tarihi (çek için)
  bankName?: string;            // Banka adı
  branchName?: string;          // Şube adı
  drawerName?: string;          // Keşideci
  drawerIdentity?: string;      // Keşidecinin TCKN / VKN'si
  endorsers?: string[];         // Cirantalar
  amount?: string;              // Tutar (formatlanmış)
  currency?: string;            // Para birimi
  amountText?: string;          // Tutar yazıyla (Birmilyon Türk Lirası)
  bounceAmount?: string;        // Karşılıksız tutar
  isBounced?: boolean;          // Karşılıksız mı
  bounceDate?: string;          // Karşılıksız tarihi
}

export interface TemplateData {
  fileNumber: string;
  filingDate: string;
  executionNumber?: string;
  executionOffice: { name: string; city: string; uyapCode?: string };
  /** Ödeme / icra emrinde paranın yatırılacağı daire hesabı; UYAP biçimlerine taşınmaz. */
  executionOfficeAccount?: { bank: string; iban: string };
  /** Kambiyo senetlerine özgü iflas yolu (`executionPath` yalnız IFLAS der). */
  cambioBankruptcy?: true;
  creditors: Array<{ 
    type: 'INDIVIDUAL' | 'COMPANY'; 
    name: string; 
    identityNo?: string; 
    taxNo?: string; 
    taxOffice?: string;
    address?: string;
    city?: string;
    district?: string;
  }>;
  lawyers: Array<{ 
    name: string; 
    barNumber: string; 
    barCity: string; 
    address?: string; 
    phone?: string; 
    fax?: string; 
    bankName?: string;
    branchName?: string;
    iban?: string;
  }>;
  debtors: Array<{ 
    type: 'INDIVIDUAL' | 'COMPANY'; 
    name: string; 
    identityNo?: string; 
    taxNo?: string; 
    taxOffice?: string;
    address?: string; 
    role?: string;
    city?: string;
    district?: string;
  }>;
  claimItems: Array<{ 
    type: string; 
    description: string; 
    amount: number; 
    currency: string; 
    dueDate?: string; 
    interestType?: string; 
    interestAmount?: number;
    interestStartDate?: string;
    interestEndDate?: string;
  }>;
  totals: { principal: number; interest: number; fees: number; total: number; currency: string };
  // K3-L Faz 2 (owner kararı 2026-09-30): takip yolu YALNIZ açıkça seçilmiş kayıttan; dosya/enstrüman türünden
  // kambiyo VARSAYILMAZ. proceedingSelection: seçim + dayanağı + açık olup olmadığı + uyarılar.
  proceedingKind?: ProceedingKind;
  proceedingSelection?: ProceedingSelection;
  /** Yalnız dosyadan üretilen ödeme emrinde: yasal sürelerin yolu (payment-order-notice). */
  paymentOrderPath?: PaymentOrderPath;
  /** İcra emrinin örneği: para alacağı ilamı, ipotek ya da ilamlı taşınır rehni (S45). */
  executionOrderPath?: ExecutionOrderPath;
  // İstemci verisiyle üretilen önizleme (kayıt yok) — çıktı TASLAK olarak işaretlenir
  isDraft?: boolean;
  // Taslağa alınmayan istemci satırları (kayıtlı kalem olmayan çek tazminatı) — yalnız not olarak belirtilir
  draftExcludedItems?: Array<{ type: string; amount: number; currency: string; reason: string }>;
  // K3-L Faz 2b: taslak çek tazminatı SUNUCUDA hesaplanır. İstemci yalnız GİRDİYİ (çekler + borçlu rolleri) gönderir;
  // tutar göndermez. Yalnız istemci önizleme yolunda (takip-talebi/word|pdf) kullanılır; kayıt yazılmaz.
  cekFormationPreview?: CekFormationPreviewInput;
  draftComputedItems?: Array<{ type: string; amount: number; currency: string; source: string; previewHash: string }>;
  draftPenaltyNotice?: string;
  // Y-60: müvekkil numarası yazılmadıysa / maskeli yazıldıysa nedeni (taslak: DraftClientIdentityService; dosyadan: getCaseData)
  draftIdentityNotice?: string;
  /** `demanded: false`: faiz istenmiyor; belgede faiz isteği, türü ve oranı yer almaz. Taslakta istemci gönderir, belgede sunucu yazar. */
  interestInfo: TemplateInterestInfo & { demanded?: boolean };
  /** Kalemlerin faizi farklıysa her birinin türü, oranı ve başlangıcı; yalnız UYAP karşılaştırmasında, belgeye ve özetine girmez. */
  itemDemands?: ItemInterestDemand[];
  /** Faiz istenip istenmediği yazılmamış yan alacakların tür adları (soru 69-A); takip talebi ve UYAP çıktısı durur. */
  undecidedInterest?: string[];
  /** Faizi yazılı nafaka satırı kalem kaydı olmadığından belgeye girmiyor; takip talebi ve UYAP çıktısı durur. */
  interestOutsideItems?: boolean;
  /** Dövizli dosyada talep biçimi, kur ve Türk Lirası karşılığı (H-05). */
  fxClaim?: FxClaimOutput;
  /** Belgenin dayandığı saklanan faiz hesabı (K-14). */
  calculationRecordId?: string;
  /** Yalnız UYAP karşılaştırmasında: takip talebinin üretilememe nedeni. */
  outputStop?: { code: string; message: string };
  /** Kayıtlı olduğu hâlde belgeye girmeyen alacak; varsa hiçbir belge çıkmaz. */
  unwrittenClaim?: UnwrittenClaim;
  /** Yalnız karma dosyada: faizli ve faizsiz kısmın ayrı hesabı (soru 53-A). */
  interestSplit?: SplitInterestDemand;
  /** Onay bekleyen taslak ön izlemesi: belgede geçen, onayı aranan metinler. */
  previewTexts?: DocumentTextKey[];
  /** Çek tazminatının yalnız keşideci ile onun avalistinden istendiği (sorumlu olmayan borçlu da takip ediliyorsa). */
  penaltyNote?: string;
  /** Belgede basılan resmî ihtarın sürüm kaydı; üretim anahtarına özeti girer. */
  officialTextKey?: OfficialTextKey;
  caseType: string;
  subCategory: string;
  executionPath: string;
  // Kambiyo (Çek/Senet) bilgileri
  instrumentInfo?: TemplateInstrumentInfo;
  instrumentInfos?: TemplateInstrumentInfo[];
  // İlam bilgileri
  courtInfo?: { 
    name: string;                 // Mahkeme adı
    caseNumber: string;           // Esas numarası
    decisionNumber: string;       // Karar numarası
    decisionDate: string;         // Karar tarihi
    summary?: string;             // İlam özeti
    /** Mahkeme ilamı dışındaki dayanak belge (soru 21): yukarıdaki alanlar yerine bu satırlar basılır. */
    basis?: { kind: string; label: string; lines: string[] };
  };
  // Kira bilgileri
  leaseInfo?: { 
    // Kayıt alanı olmayan üç bilgi: uydurulmaz, yoksa boş kalır ve kira belgesi üretilmez (YR-1b)
    leaseType?: string;           // Kira türü
    yearlyRent?: string;          // Yıllık kira bedeli
    contractType?: string;        // Sözleşme şekli
    propertyAddress: string;      // Kiralanan taşınmaz adresi
    startDate?: string;           // Kira başlangıç tarihi
    endDate?: string;             // Kira bitiş tarihi
  };
  // Rehin/İpotek bilgileri
  collateralInfo?: PledgeInfo;
  // Tereke bilgileri
  estateInfo?: {
    deceasedName: string;
    heirs: Array<{ name: string; address: string }>;
  };
  seizureInfo?: { date: string; location: string; items: Array<{ description: string; value: number }> };
}

export interface GeneratedDocument {
  title: string;
  content: string;
  format: 'text' | 'html';
  templateCode: string;
  /** Şablonun hangi takip yolu seçimine dayandığı; explicit=false → açık seçim yok (ilamsız varsayıldı) */
  selection?: ProceedingSelection;
  /** Belge çıktı; kullanıcının göndermeden önce denetlemesi ya da tamamlaması gerekenler. */
  warnings?: string[];
}

// UDF (UYAP Document Format) yapısı
export interface UdfDocument {
  version: string;
  documentType: string;
  documentCode: string;
  createdAt: string;
  metadata: {
    fileNumber: string;
    executionOfficeCode?: string;
    caseType: string;
    subCategory: string;
    /** Y-60: alacaklı numarası maskeli yazıldıysa nedeni. */
    identityNotice?: string;
    /** Dosyasız taslakta çek tazminatının nasıl gösterildiği ya da neden yer almadığı. */
    penaltyNotice?: string;
  };
  content: {
    sections: Array<{
      type: string;
      title?: string;
      data: Record<string, any>;
    }>;
  };
  signature?: {
    lawyerBarNumber: string;
    lawyerName: string;
    timestamp: string;
  };
}

/**
 * F08 R03 PR-8 (§3.18) — takip talebi çıktılarında alacaklı adres satırı.
 *
 * Dosya yolunda `address` kanonik çözümleyicinin (`resolveClientAddress`) satırıdır ve ilçe / ili
 * ZATEN taşır ("Sokak, İlçe/İl, …"); ilçe ve il ayrıca eklenince çıktıda ikişer kez görünüyordu.
 * Taslak (sihirbaz) yolunda `address` yalnız sokak olabilir; o durumda ekleme sürer.
 *
 * Kural: ilçe / il, adres satırının `,` ya da `/` ile ayrılmış bir PARÇASINA eşitse (tr-TR
 * harf duyarsız) yeniden eklenmez. Parça eşitliği aranır, alt dize DEĞİL: "İstanbul Caddesi"
 * sokağı, "İstanbul" ilinin yazılmasını engellemez. İlçe / il değerinin kendisi ayırıcı
 * içeriyorsa ("İlçe / İl" tek alana yazılmış) bütün parçaları satırda aranır.
 * Çözümleyici sırası ve veri değişmez.
 *
 * @remarks Çağrıldığı yerler:
 * - TemplateEngineService.generateTakipTalebiPdfFormatted()
 * - TemplateEngineService.generateTakipTalebiWordFormatted()
 */
export const formatCreditorAddressLine = fullAddressLine;

/**
 * FINAL-R01 B15-6a — kayıtlı vergi dairesi (Client.taxOffice / Debtor.taxOffice) → resmî çıktı verisi.
 *
 * Dolu değer kırpılarak taşınır. Boş / yalnız boşluk / metin olmayan değer `undefined` döner: alan veriye
 * girmez ve üretim kaydı veri parmak izi bugünkü hâliyle kalır.
 *
 * @remarks Çağrıldığı yerler:
 * - TemplateEngineService.getCaseData() (alacaklı ve borçlu eşlemesi)
 * - formatTaxIdentity()
 */
function registeredTaxOffice(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return value.trim() || undefined;
}

/**
 * F08 EK-4 — takip talebinde tüzel kişinin vergi kimliği parantezi (PDF ve Word aynı metni basar).
 * Vergi dairesi girilmemişse yalnız vergi numarası yazılır: ilçe adı vergi dairesi adı değildir, onun yerine
 * basılmaz; ilçe yalnız adres satırında kalır.
 *
 * @remarks Çağrıldığı yerler:
 * - TemplateEngineService.generateTakipTalebiPdfFormatted()
 * - TemplateEngineService.generateTakipTalebiWordFormatted()
 */
function formatTaxIdentity(party: { taxNo?: string; taxOffice?: string }, label: 'Vergi Numarası' | 'Vergi No'): string {
  const taxOffice = registeredTaxOffice(party.taxOffice);
  return ` (${taxOffice ? `Vergi Dairesi: ${taxOffice} ` : ''}${label}: ${party.taxNo})`;
}

/** Fark yalnız UYAP satırında faiz türünün (ve ona bağlı oranın) boş olmasından mı doğuyor? */
/// <remarks>Çağrıldığı yerler: TemplateEngineService.assertSettledOrCause().</remarks>
const onlyMissingTypeOnUyap = (differences: readonly InterestDifference[]): boolean =>
  differences.some(({ alan }) => alan === 'faiz türü') && differences.every(({ alan, uyap }) => ['faiz türü', 'faiz oranı'].includes(alan) && uyap === 'kayıtlı değil');

/** Biçimli PDF / Word takip talebinin 1. maddesindeki alacaklılar: ad, numara ve adres. */
/// <remarks>Çağrıldığı yerler: TemplateEngineService.generateTakipTalebiPdfFormatted(), generateTakipTalebiWordFormatted().</remarks>
const creditorBlock = (creditors: TemplateData['creditors']): string =>
  creditors
    .map((creditor) => {
      const number = creditor.taxNo ? formatTaxIdentity(creditor, 'Vergi Numarası') : creditor.identityNo ? ` (T.C. Kimlik No: ${creditor.identityNo})` : '';
      return `${creditor.name}${number}${creditor.address ? `\n${formatCreditorAddressLine(creditor)}` : ''}`;
    })
    .join('\n\n');

/** Takip talebinin dayandığı maddeler; bütün biçimlerde aynıdır. */
const REQUEST_ARTICLES: Partial<Record<ProceedingKind, string>> = { ILAMLI: '(İİK m.8, 32 vd.)', NAFAKA: '(İİK m.8, 32 vd.)', KAMBIYO_CEK: '(İİK m.8, 58, 167 vd.)', KAMBIYO_SENET: '(İİK m.8, 58, 167 vd.)' };
/// <remarks>Çağrıldığı yerler: generateTakipTalebiPdfFormatted(), generateTakipTalebiWordFormatted(), replaceVariables().</remarks>
const requestArticles = (data: TemplateData): string => (data.cambioBankruptcy ? REQUEST_ARTICLES.KAMBIYO_SENET : REQUEST_ARTICLES[data.proceedingSelection?.kind as ProceedingKind]) ?? '(İİK m.8, 58)';

/** İmza bölümünün ilk satırı: sondaki girintili satırlar, üstlerindeki tarih ya da istem satırı ve ondan önceki son metin (ihtar). İmza yoksa satır sayısı. */
/// <remarks>Çağrıldığı yerler: TemplateEngineService.textToPdf(), textToWord().</remarks>
const signatureStart = (lines: readonly string[]): number => {
  let index = lines.length;
  while (index > 0 && (!lines[index - 1].trim() || /^ {20,}\S/.test(lines[index - 1]))) index -= 1;
  if (index === lines.length) return index;
  let text = index - 2;
  while (text >= 0 && !lines[text].trim()) text -= 1;
  return Math.max(0, text);
};

/** Takip talebi tablosunda sayfa sonunda bölünmeyen satırın en çok satır sayısı (sayfanın yaklaşık dörtte biri). */
const SHORT_ROW_LINES = 20;
/** Başlık (%25) ve değer (%75) sütununa 8 puntoda sığan harf; PDF ve Word için ortak, temkinli. */
const LABEL_CHARS = 24;
const VALUE_CHARS = 80;
const wrappedLines = (text: string, chars: number): number => text.split('\n').reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / chars)), 0);
/// <remarks>Çağrıldığı yerler: generateTakipTalebiPdfFormatted(), generateTakipTalebiWordFormatted().</remarks>
const isShortRow = (label: string, value: string): boolean => Math.max(wrappedLines(label, LABEL_CHARS), wrappedLines(value, VALUE_CHARS)) <= SHORT_ROW_LINES;

@Injectable()
export class TemplateEngineService {
  private readonly logger = new Logger(TemplateEngineService.name);
  private templates: Map<string, any> = new Map();

  constructor(
    private prisma: PrismaService,
    private rateProvider: RateProviderService,
    // K3-L Faz 2: üretilen belge denetimi (mevcut AuditService; testlerde mock prisma ile sessizce başarısız olur)
    @Optional() private readonly auditService: AuditService = new AuditService(prisma),
    // Soru 23-A: takip talebi / UYAP farkı kapısı. @Optional DEĞİL: çalışan uygulamada bu servis yoksa modül açılmaz.
    private readonly dispute?: TakipUyapDisputeService,
    // Belgenin faizi hesap motorundan (T-04), dayandığı hesap saklanır (K-14). Aynı nedenle @Optional DEĞİL.
    private readonly caseBalance?: CaseBalanceService,
    private readonly calculationRecords?: CalculationRecordService,
  ) {
    this.loadTemplates();
  }

  private loadTemplates(): void {
    // Takip Talebi sablonlari (Ornek 1)
    this.templates.set('ORNEK_1_ILAMSIZ', this.getIlamsizTemplate());
    this.templates.set('ORNEK_1_KAMBIYO_CEK', this.getKambiyoCekTemplate());
    this.templates.set('ORNEK_1_KAMBIYO_SENET', this.getKambiyoSenetTemplate());
    this.templates.set('ORNEK_1_ILAMLI', this.getIlamliTemplate());
    this.templates.set('ORNEK_1_NAFAKA', this.getNafakaTemplate());
    this.templates.set('ORNEK_1_KIRA', this.getKiraTemplate());
    // Odeme Emri sablonlari (Ornek 7)
    this.templates.set('ORNEK_7_ILAMSIZ', this.getOdemeEmriIlamsizTemplate());
    this.templates.set('ORNEK_7_KAMBIYO', this.getOdemeEmriKambiyoTemplate());
    for (const path of Object.keys(SPECIAL_PATH_TITLES) as SpecialPaymentOrderPath[]) this.templates.set(`ODEME_EMRI_${path}`, this.getSpecialPaymentOrderTemplate(path));
    // Icra Emri sablonlari (Ornek 4-5)
    this.templates.set('ORNEK_4_ILAMLI', this.getIcraEmriTemplate());
    this.templates.set('ORNEK_5_NAFAKA', this.getIcraEmriNafakaTemplate());
    this.templates.set('ORNEK_6_IPOTEK', this.getPledgeExecutionOrderTemplate('IPOTEK'));
    this.templates.set('ORNEK_44_TASINIR_REHNI', this.getPledgeExecutionOrderTemplate('TASINIR_REHNI'));
    // Haciz Tutanagi
    this.templates.set('HACIZ_TUTANAGI', this.getHacizTutanagiTemplate());
    // Karşılıksız Çek Şikayeti
    this.templates.set('KARSILIKSIZ_CEK_SIKAYET', this.getKarsiliksizCekSikayetTemplate());
    this.logger.log(`${this.templates.size} belge sablonu yuklendi`);
  }

  generateTakipTalebi(data: TemplateData): GeneratedDocument {
    const selection = this.resolveSelection(data);
    const templateCode = this.getTemplateCode(selection);
    const template = this.templates.get(templateCode);
    if (!template) {
      this.logger.warn(`Sablon bulunamadi: ${templateCode}`);
      return { ...this.generateDefaultTakipTalebi(data), selection };
    }
    return this.markedDraft({ title: 'TAKİP TALEBİ (ÖRNEK 1)', content: this.renderTemplate(template, data), format: 'text', templateCode, selection }, data);
  }

  generateOdemeEmri(data: TemplateData): GeneratedDocument {
    // K3-L Faz 2 (owner kararı 2026-09-30): kambiyo ödeme emri YALNIZ takip yolu AÇIKÇA kambiyo seçilmişse;
    // dosya/enstrüman türünden kambiyo varsayılmaz (açık seçim yoksa ilamsız + selection.explicit=false).
    // Başlık şablon içeriğiyle tutarlı (kambiyo şablonu metninde "ORNEK NO: 10").
    const selection = this.resolveSelection(data);
    const path = data.paymentOrderPath ?? resolvePaymentOrderPath(draftPaymentOrderSource(data), selection);
    const templateCode = path === 'KAMBIYO' ? 'ORNEK_7_KAMBIYO' : path === 'ILAMSIZ' ? 'ORNEK_7_ILAMSIZ' : `ODEME_EMRI_${path}`;
    const template = this.templates.get(templateCode);
    const title = path === 'KAMBIYO' ? 'ÖDEME EMRİ (ÖRNEK 10)' : path === 'ILAMSIZ' ? 'ÖDEME EMRİ (ÖRNEK 7)' : `ÖDEME EMRİ (ÖRNEK ${PAYMENT_ORDER_FORM_NUMBERS[path]}, ${SPECIAL_PATH_TITLES[path].toLocaleUpperCase('tr-TR')})`;
    return this.markedDraft({ title, content: this.renderTemplate(template, data), format: 'text', templateCode, selection }, data);
  }

  generateIcraEmri(data: TemplateData): GeneratedDocument {
    const selection = this.resolveSelection(data);
    if (data.executionOrderPath === 'IPOTEK' || data.executionOrderPath === 'TASINIR_REHNI') {
      const isMortgage = data.executionOrderPath === 'IPOTEK';
      const code = isMortgage ? 'ORNEK_6_IPOTEK' : 'ORNEK_44_TASINIR_REHNI';
      return { title: isMortgage ? 'İCRA EMRİ (ÖRNEK 6, İPOTEK)' : 'İCRA EMRİ (ÖRNEK 44, TAŞINIR REHNİ)', content: this.renderTemplate(this.templates.get(code), data), format: 'text', templateCode: code, selection };
    }
    const isNafaka = selection.kind === 'NAFAKA';
    const templateCode = isNafaka ? 'ORNEK_5_NAFAKA' : 'ORNEK_4_ILAMLI';
    const template = this.templates.get(templateCode);
    return this.markedDraft({ title: isNafaka ? 'NAFAKA İCRA EMRİ (ÖRNEK 4-5)' : 'İCRA EMRİ (ÖRNEK 4-5)', content: this.renderTemplate(template, data), format: 'text', templateCode, selection }, data);
  }

  generateHacizTutanagi(data: TemplateData): GeneratedDocument {
    const template = this.templates.get('HACIZ_TUTANAGI');
    return { title: 'HACİZ TUTANAĞI', content: this.renderTemplate(template, data), format: 'text', templateCode: 'HACIZ_TUTANAGI' };
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TemplateEngineController.generateTakipTalebiFromCase() → GET /template-engine/takip-talebi/case/:caseId (takip talebi üretimi)
  /// - PdfController.downloadTakipTalebi() → GET /pdf/takip-talebi/:caseId (legacy PDF üretimi)
  /// </remarks>
  async generateTakipTalebiFromCase(caseId: string, tenantId: string, actorUserId?: string): Promise<GeneratedDocument> {
    const caseData = await this.getCaseDataForOfficialTotals(caseId, tenantId, 'takip-talebi', 'TEXT', this.identityAccess('takip-talebi', 'TEXT', actorUserId));
    return this.withIdentityNotice(this.generateTakipTalebi(caseData), caseData);
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TemplateEngineController.generateOdemeEmriFromCase() → GET /template-engine/odeme-emri/case/:caseId (ödeme emri üretimi)
  /// </remarks>
  async generateOdemeEmriFromCase(caseId: string, tenantId?: string, actorUserId?: string): Promise<GeneratedDocument> {
    const caseData = await this.getCaseDataForOfficialTotals(caseId, tenantId, 'odeme-emri', 'TEXT', undefined, actorUserId);
    return this.generateOdemeEmri(caseData);
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TemplateEngineController.generateIcraEmriFromCase() → GET /template-engine/icra-emri/case/:caseId (icra emri üretimi)
  /// </remarks>
  async generateIcraEmriFromCase(caseId: string, tenantId?: string, actorUserId?: string): Promise<GeneratedDocument> {
    const caseData = await this.getCaseDataForOfficialTotals(caseId, tenantId, 'icra-emri', 'TEXT', undefined, actorUserId);
    return this.generateIcraEmri(caseData);
  }

  getAvailableTemplates(): Array<{ code: string; name: string; category: string }> {
    return [
      { code: 'ORNEK_1_ILAMSIZ', name: 'Ilamsiz Takip Talebi', category: 'Takip Talebi' },
      { code: 'ORNEK_1_KAMBIYO_CEK', name: 'Kambiyo (Cek) Takip Talebi', category: 'Takip Talebi' },
      { code: 'ORNEK_1_KAMBIYO_SENET', name: 'Kambiyo (Senet) Takip Talebi', category: 'Takip Talebi' },
      { code: 'ORNEK_1_ILAMLI', name: 'Ilamli Takip Talebi', category: 'Takip Talebi' },
      { code: 'ORNEK_1_NAFAKA', name: 'Nafaka Takip Talebi', category: 'Takip Talebi' },
      { code: 'ORNEK_1_KIRA', name: 'Kira Alacagi Takip Talebi', category: 'Takip Talebi' },
      { code: 'ORNEK_7_ILAMSIZ', name: 'Ilamsiz Odeme Emri', category: 'Odeme Emri' },
      { code: 'ORNEK_7_KAMBIYO', name: 'Kambiyo Odeme Emri', category: 'Odeme Emri' },
      { code: 'ORNEK_4_ILAMLI', name: 'Ilamli Icra Emri', category: 'Icra Emri' },
      { code: 'ORNEK_5_NAFAKA', name: 'Nafaka Icra Emri', category: 'Icra Emri' },
      { code: 'ORNEK_6_IPOTEK', name: 'Ipotek Icra Emri', category: 'Icra Emri' },
      { code: 'ORNEK_44_TASINIR_REHNI', name: 'Ilamli Tasinir Rehni Icra Emri', category: 'Icra Emri' },
      { code: 'HACIZ_TUTANAGI', name: 'Haciz Tutanagi', category: 'Haciz' },
      // Ceza Davaları
      { code: 'KARSILIKSIZ_CEK_SIKAYET', name: 'Karşılıksız Çek Şikayet Dilekçesi', category: 'Ceza Davaları' },
      { code: 'DOLANDIRICILIK_SUC_DUYURUSU', name: 'Dolandırıcılık Suç Duyurusu', category: 'Ceza Davaları' },
      { code: 'GUVENI_KOTUYE_KULLANMA', name: 'Güveni Kötüye Kullanma Şikayeti', category: 'Ceza Davaları' },
      // Hukuk Davaları
      { code: 'ITIRAZIN_IPTALI', name: 'İtirazın İptali Dava Dilekçesi', category: 'Hukuk Davaları' },
      { code: 'ITIRAZIN_KALDIRILMASI', name: 'İtirazın Kaldırılması Dilekçesi', category: 'Hukuk Davaları' },
      { code: 'TASARRUFUN_IPTALI', name: 'Tasarrufun İptali Dava Dilekçesi', category: 'Hukuk Davaları' },
      { code: 'MENFI_TESPIT', name: 'Menfi Tespit Dava Dilekçesi', category: 'Hukuk Davaları' },
    ];
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TemplateEngineService.generateTakipTalebiFromCase() → takip talebi verisi
  /// - TemplateEngineService.generateOdemeEmriFromCase() → ödeme emri verisi
  /// - TemplateEngineService.generateIcraEmriFromCase() → icra emri verisi
  /// - TemplateEngineService.generatePdfFromCase() → PDF üretim verisi
  /// - TemplateEngineService.generateWordFromCase() → Word üretim verisi
  /// - TemplateEngineService.generateUdfFromCase() → UDF üretim verisi
  /// - TemplateEngineService.generateXmlFromCase() → XML üretim verisi
  /// - TemplateEngineService.generateKarsiliksizCekSikayetFromCase() → karşılıksız çek şikayet verisi
  /// - TemplateEngineService.generateItirazinIptaliFromCase() → itirazın iptali verisi
  /// - TemplateEngineService.generateTasarrufunIptaliFromCase() → tasarrufun iptali verisi
  /// - TemplateEngineService.generateDolandiricilikSucDuyurusuFromCase() → suç duyurusu verisi
  /// - TemplateEngineService.generateDocumentFromCase() → merkezi doküman üretim verisi
  /// </remarks>
  private async getCaseData(
    caseId: string,
    tenantId?: string,
    identityAccess?: CaseDocumentIdentityAccess,
    purpose?: CaseDataPurpose,
    actorUserId?: string,
  ): Promise<TemplateData> {
    const document = typeof purpose === 'object' ? purpose : undefined;
    const documentType = document?.type;
    // CLIENT-SEC-H1 (S2): fail-closed. Opsiyonel-tenantId fail-open fallback ({id: caseId})
    // KALDIRILDI; tenantId yoksa case yüklenmez. Tüm generate*FromCase yolları buradan geçtiği
    // için bu guard hepsini cross-tenant sızıntıya karşı korur.
    if (!tenantId) {
      throw new ForbiddenException('Tenant context required');
    }
    const where = { id: caseId, tenantId };
    const caseRecord = await (this.prisma as any).case.findFirst({
      where,
      include: {
        executionOffice: true,
        // I07: resmi şablon çıktısı yapısal ClientAddress'i (varsa) OKUR. I01/I03 ile AYNI
        // sözleşme: yalnız isCurrent=true, isPrimary desc sıralı.
        caseClients: {
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          include: {
            client: {
              include: {
                addresses: {
                  where: { isCurrent: true },
                  orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
                },
              },
            },
          },
        },
        formType: true,
        // Kullanıcının "Takip Türü" seçimi (açık takip yolu kaynağı)
        takipTuru: { select: { code: true } },
        // K3-L Faz 2: kararlı sıra (imzacı/ilk borçlu rastgele olmasın)
        lawyers: { include: { lawyer: true }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
        debtors: {
          where: { lifecycleStatus: 'ACTIVE' },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          include: { 
            debtor: {
              include: {
                debtorAddresses: addressRows(true),
                estateHeirs: true,
              }
            },
            selectedAddress: addressRows(true),
          } 
        }, 
        dues: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
        // K3-L Faz 2: kararlı sıra. Durum filtresi KODDA uygulanır (isTemplateEligibleClaimItem): "dosyada hiç kalem
        // yok" ile "kalem var ama hepsi iptal/feragat" ayrımı için tüm kayıtlar okunur.
        claimItems: { orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }] },
      },
    });
    if (!caseRecord) throw new NotFoundException('Dosya bulunamadı');
    if (!caseRecord.debtors?.length) {
      throw new BadRequestException('Operasyonel çıktı için aktif borçlu bulunmuyor');
    }
    // Kalemler, tutarlar ve takip günü takip talebi ile UYAP çıktılarının ortak kaynağından gelir (filing-claims.ts)
    const { filingDate, claimItems: filedItems, totals } = filingClaimsOf(caseRecord);
    const hasClaimItemRecords = (caseRecord.claimItems?.length ?? 0) > 0;
    const rows = filingRows(caseRecord);
    const claimItems = filedItems.map((item, index) => (rows[index] && declinesInterest(demandItemOf(rows[index])) ? { ...item, interestType: undefined } : item));

    // Faiz isteği kalemin HAM kaydından okunur; yukarıdaki satırlara varsayılan faiz türü yazılmıştır
    const demandItems = rows.map(demandItemOf);
    const undecidedInterest = undecidedInterestLabels(demandItems);
    const interestOutsideItems = hasClaimItemRecords && hasInterestOnlyInDues(caseRecord.dues ?? []);
    const unwrittenClaim = findUnwrittenClaim(caseRecord.dues ?? [], caseRecord.claimItems ?? [], caseRecord);
    const interestSplit = splitInterestDemand(demandItems.map((item, index) => ({ ...item, amount: claimItems[index].amount })));
    // Kalemi olmayan eski dosyanın asıl alacağı: faizin istenmediğine dair kayıt yoktur
    let interestDemanded = isInterestDemanded(demandItems) || (rows.length === 0 && claimItems.length > 0);

    // Seçilen form: ilişki yoksa Case.subType form kodundan (sihirbaz form kodunu subType'a yazar)
    const selectedFormType =
      caseRecord.formType ??
      (caseRecord.subType
        ? ((await this.prisma.formType?.findUnique?.({ where: { code: String(caseRecord.subType) } })) ?? null)
        : null);
    const classificationSource = {
      type: caseRecord.type,
      subCategory: caseRecord.subCategory,
      subType: caseRecord.subType,
      proceedingType: caseRecord.proceedingType,
      takipTuruCode: caseRecord.takipTuru?.code ?? null,
      executionPath: caseRecord.executionPath ?? null,
      bankruptcyType: caseRecord.bankruptcyType ?? null,
      judgmentExecutionType: caseRecord.judgmentExecutionType ?? null,
      formType: selectedFormType,
    };
    const { selection, instruments } = await readFilingSelection(this.prisma, { ...caseRecord, formType: selectedFormType });
    // Kira bilgilerini çek
    let leaseInfo: TemplateData['leaseInfo'] = undefined;
    if (selection.kind === 'KIRA' || caseRecord.subCategory === 'KIRA') {
      const lease = await (this.prisma as any).caseLease.findFirst({ where: { caseId } });
      if (lease) {
        leaseInfo = {
          propertyAddress: lease.propertyAddress || '',
          startDate: toISO(lease.startDate) ?? undefined,
          endDate: toISO(lease.endDate) ?? undefined,
        };
      }
    }
    
    // İlam bilgisi (YR-1): CaseJudgment kaydı ve ekrandan açılışta kaleme yazılan ilam bilgisi. Yalnız ilam basan belgede
    // yüklenir; eksik ya da çelişkili ilam belgeye TAŞINMAZ (boş mahkeme / esas / karar basılmaz).
    const printsCourt = Boolean(documentType && requiresCourtInfo(selection.kind, caseRecord.subCategory, documentType));
    const checksPath = Boolean(documentType && !selection.explicit); // takip yolu seçilmemiş: ilam / kira kaydı aranır
    const judgments =
      printsCourt || checksPath
        ? await (this.prisma as any).caseJudgment.findMany({ where: { caseId, tenantId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] })
        : [];
    const leaseCount: number = checksPath ? await (this.prisma as any).caseLease.count({ where: { caseId, tenantId } }) : 0;
    const court = printsCourt ? resolveCourtInfo(judgments, caseRecord.claimItems || []) : { missing: [], conflicting: [] };
    const courtInfo: CourtInfo | undefined = court.courtInfo;
    
    // Çek/Senet bilgilerini çek
    const instrumentInfos: TemplateInstrumentInfo[] = instruments.map((instrument: any) => {
      // Tutarı yazıyla ifade et
      const amountText = amountInWords(Number(instrument.amount || 0), instrument.currency || 'TRY');

      return {
        id: instrument.id,
        type: instrument.instrumentType || 'CEK',
        serialNo: instrument.serialNo,
        instrumentNo: instrument.serialNo, // kayıttaki tek numara alanı
        issueDate: toISO(instrument.issueDate) ?? undefined,
        dueDate: toISO(instrument.maturityDate ?? instrument.dueDate) ?? undefined,
        presentationDate: toISO(documentedPresentmentDate(instrument) ?? instrument.presentationDate) ?? undefined,
        bankName: instrument.bankName,
        branchName: instrument.bankBranch || instrument.branchName,
        drawerName: instrument.drawerName,
        drawerIdentity: instrument.drawerIdentity ?? undefined,
        endorsers: extractEndorserNames(instrument.endorsers),
        amount: this.formatMoney(Number(instrument.amount || 0)),
        currency: instrument.currency || 'TRY',
        amountText: amountText,
        bounceAmount: this.formatMoney(Number(instrument.amount || 0)),
        isBounced: instrument.isBounced,
        bounceDate: toISO(instrument.bounceDate) ?? undefined,
      };
    });
    const instrumentInfo = instrumentInfos[0];
    const pledges = documentType && pledgePathOf(classificationSource) ? await readPledgeRows(this.prisma, tenantId, caseId) : [];
    const readsRequestOnly = Boolean(document?.onRequest);
    if (documentType && !readsRequestOnly) {
      assertCaseDocumentRequirements({ selection, source: classificationSource, documentType, court, pledges, evidence: { judgments, claimItems: caseRecord.claimItems, leaseCount } });
    }
    const collateralInfo = (documentType && !readsRequestOnly && casePledgeInfo(classificationSource, pledges, documentType)) || undefined;
    const paymentOrderPath = documentType === 'odeme-emri' ? resolvePaymentOrderPath(classificationSource, selection) : undefined;
    if (paymentOrderPath && isSpecialPaymentOrderPath(paymentOrderPath) && ['XML', 'UDF'].includes(document!.format)) {
      throw new BadRequestException({ code: 'ODEME_EMRI_BELGE_KODU_YOK', message: 'Rehin, ipotek ve iflas yolundaki ödeme emrinin bu biçimdeki belge kodu doğrulanmadı; belge üretilmedi. Metin, PDF ya da Word biçimini alın.' });
    }
    const executionOrderPath = documentType === 'icra-emri' ? resolveExecutionOrderPath(classificationSource, selection) : undefined;
    if (executionOrderPath && executionOrderPath !== 'PARA' && ['XML', 'UDF'].includes(document!.format)) {
      throw new BadRequestException({ code: 'ICRA_EMRI_BELGE_KODU_YOK', message: 'Rehin ve ipotek yolundaki icra emrinin bu biçimdeki belge kodu doğrulanmadı; belge üretilmedi. Metin, PDF ya da Word biçimini alın.' });
    }
    const officialTextKey: OfficialTextKey | undefined = paymentOrderPath
      ? `ODEME_EMRI_${paymentOrderPath}`
      : executionOrderPath && (executionOrderPath === 'PARA' && selection.kind === 'NAFAKA' ? 'ICRA_EMRI_NAFAKA' : `ICRA_EMRI_${executionOrderPath}`);
    // Akit tablosuna dayanan ipotekte ilam yoktur: takip talebinin ilam bölümü boş mahkeme / esas satırıyla basılmaz
    const printedSelection: ProceedingSelection =
      documentType === 'takip-talebi' && selection.kind === 'ILAMLI' && !courtInfo && mortgageDeedNature(pledges) ? { ...selection, kind: 'ILAMSIZ' } : selection;
    const executionPath = documentType ? filingExecutionPath(classificationSource) : caseRecord.executionPath || 'HACIZ';
    const estateInfo = documentType ? estateHeirsOf(caseRecord.debtors, true) : undefined;
    if (estateInfo && isUyapFileFormat(document!.format)) throw estateUyapFormatError();
    if (documentType && hasClaimItemRecords && rows.length === 0) {
      throw new BadRequestException({ code: NO_ACTIVE_CLAIM_CODE, message: NO_ACTIVE_CLAIM_DOCUMENT_MESSAGE });
    }
    // Soru 69-A: alacağı girilmemiş dosyadan 0,00 tutarlı belge çıkmaz
    if (documentType && !(totals.total > 0)) {
      throw new BadRequestException({ code: NO_CLAIM_CODE, message: NO_CLAIM_DOCUMENT_MESSAGE });
    }
    // Toplamın para birimi faizden ÖNCE: karma para birimli dosya oran nedeniyle değil kendi nedeniyle durur
    if (documentType) this.assertTotalsCurrencyValid(caseId, claimItems, totals.currency, 'CASE');
    else if (purpose === 'PETITION') this.assertTotalsCurrencyValid(caseId, claimItems, totals.currency, 'PETITION');

    const claims = { filingDate, claimItems, totals };
    // Soru 6-A: kimlik erişim izinden ÖNCE. Dilekçe ve karşılıksız çek şikâyeti faiz oranı basmaz: oran aranmaz.
    const printsInterest = document !== undefined && printsInterestDemand(document.type, document.format);
    let interestInfo: TemplateData['interestInfo'] = INTEREST_NOT_RESOLVED;
    let itemDemands: ItemInterestDemand[] | undefined;
    let principalLines: FilingInterestLine[] | undefined;
    const filedRows = rows.map((record) => ({ record, demand: demandItemOf(record) }));
    let texts: ReadonlySet<DocumentTextKey> = new Set();
    // Büronun geçerli metin onayları. `texts` UYAP biçiminde boş kalır (o biçim onaylı cümleyi taşıyamaz); durma nedeni `approved` ile seçilir
    const approved: ReadonlySet<DocumentTextKey> = document?.preview ? new Set(DOCUMENT_TEXT_KEYS) : document || purpose === 'CASE' ? await readApprovedTexts(this.prisma, tenantId) : new Set();
    let previewTexts: DocumentTextKey[] | undefined;
    // Hesap motorunun takip günü sonucu: oran motorun satırından yazılır, motor duruyorsa belge de durur (T-04, T-07)
    let engine: Awaited<ReturnType<typeof readFilingEngine>> = null;
    // Soru 50-A: defterde karşılığı olmayan eski tahsilat varken faiz istenmese de borç belgesi çıkmaz
    const collectionStop = document || purpose === 'CASE'
      ? await unledgeredCollectionStop({ prisma: this.prisma, actorUserId: actorUserId ?? document?.actorUserId ?? identityAccess?.actorUserId }, tenantId, caseId)
      : null;
    if (document && collectionStop) throw engineStopError(collectionStop);
    if (document || purpose === 'CASE') {
      if (!interestDemanded && (await hasPendingInterestDeclaration(this.prisma, tenantId, hasClaimItemRecords ? rows.map((item) => item.id) : []))) {
        if (printsInterest) throw interestDeclarationPendingError();
        interestDemanded = !document; // UYAP karşılaştırması da beyan sonuçlanana kadar faizsiz sayılmaz
      }
      if (printsInterest && interestOutsideItems) throw interestOutsideError();
      if (printsInterest && undecidedInterest.length > 0) throw interestUndecidedError(undecidedInterest); // soru 69-A
      if (interestDemanded || printsInterest) engine = await readFilingEngine(this.caseBalance, tenantId, caseRecord, claims, { prisma: this.prisma, actorUserId: actorUserId ?? document?.actorUserId ?? identityAccess?.actorUserId });
      // Oran yalnız hesap motorunun kaynağından: takip gününü kapsayan DOĞRULANMIŞ satır yoksa belge durur (ödeme / icra emri dahil)
      const resolve = () => filingInterestOf(this.prisma, this.rateProvider, tenantId, caseRecord, { filingDate, totals }, selection.kind, engine);
      if (interestDemanded || printsInterest) {
        const { itemDemands: perItem, ...resolved } = await (document ? stopWithoutRate(resolve) : this.withoutRate(resolve));
        [interestInfo, itemDemands] = [resolved, perItem];
      }
      // Yan alacağın kendi faizi ve çevrilen döviz alacağının ham günü UYAP dosyasıyla kalem kalem karşılaştırılır (soru 6-B, 19-A)
      if (interestDemanded && filingDate && interestInfo.accrual === 'ACCRUES' && !interestInfo.rateStop && (interestInfo.fxInterestBeforeFiling || interestSplit)) {
        principalLines = await filingInterestLines(this.prisma, tenantId, caseRecord, claims, selection.kind, { ...interestInfo, itemDemands });
        itemDemands = await comparedDemands(this.rateProvider, tenantId, caseRecord, filedRows, principalLines, filingDate, itemDemands, Boolean(interestInfo.fxInterestBeforeFiling));
      }
      if (!interestDemanded) interestInfo = interestInfo.accrual === 'ACCRUES' ? interestInfo : { ...NO_INTEREST_DEMAND, ...(interestInfo.statement ? { statement: interestInfo.statement } : {}) };
    }
    if (printsInterest) {
      // Soru 10-B: UYAP kodu eksikse yalnız UYAP'a yüklenen biçim durur; metin, Word ve PDF öteki bütün kapılardan geçer
      if (interestDemanded) assertNoInterestOnInterest(caseRecord);
      // Onaylı belge metinleri yalnız metin, PDF ve Word'de basılır; UYAP biçimi bu ayrımı taşımaz, onaydan sonra da durur
      if (interestDemanded && !isUyapFileFormat(document!.format)) texts = approved;
      if (interestDemanded) assertNoFxInterestBeforeFiling(interestInfo, approved);
      if (isUyapFileFormat(document!.format)) assertInterestCodesVerified(this.unverifiedCodesOf(interestDemanded, interestInfo, demandItems));
      // Soru 23-A ve 12-A: UYAP dosyasıyla fark varsa takip talebi de, aynı alacağı yazan ödeme / icra emri de çıkmaz
      await this.assertSettledOrCause(caseId, tenantId, this.interestClaimOf(caseRecord, { interestInfo, itemDemands, filingDate, totals }, interestDemanded, false, texts.has('FAIZ_KALEM_KALEM'), isUyapFileFormat(document!.format) ? {} : pendingTexts(['FAIZ_KALEM_KALEM'])), interestDemanded ? engine?.stop : null, interestDemanded ? (caseRecord.claimItems ?? []) : []);
      if (interestDemanded) assertWrittenRatesMatchTable(caseRecord, totals.currency, interestInfo, engine);
      // Soru 53-A: faizli ve faizsiz kalem ayrı cümle ister; metni onaylanana kadar belge bekler. XML / UDF tek faiz bölümü taşır.
      // Fark kapısından SONRA: UYAP ile fark, karma dosyada da kaydedilir ve önce o giderilir.
      // Metin onaylıysa UYAP biçimi aşağıda, öteki kapılardan ve metin onayından sonra kendi nedeniyle durur.
      if (interestSplit && !approved.has('FAIZ_KARMA') && !approved.has('FAIZ_KALEM_KALEM')) {
        throw mixedInterestPendingError(mixedInterestPendingMessage(demandItems), isUyapFileFormat(document!.format) ? {} : pendingTexts(['FAIZ_KARMA']));
      }
      if (interestDemanded !== (interestInfo.accrual === 'ACCRUES')) {
        throw new BadRequestException({ code: INTEREST_CONTRADICTORY_CODE, message: INTEREST_CONTRADICTORY_MESSAGE });
      }
    }
    // Fark kapısından SONRA: UYAP ile fark önce kaydedilir. Ödeme / icra emri ve dilekçe dahil hiçbir belge eksik alacakla çıkmaz.
    if (documentType || purpose === 'PETITION') assertClaimFullyWritten(unwrittenClaim);
    // Soru 13-A: takip öncesi faiz ayrı satır olur, cümle takip gününden başlar. UYAP karşılaştırması ('CASE') kayıttaki ham günü okur.
    let filed = { claims, interestInfo };
    const readInterestLines = async () =>
      interestLinesOf(this.rateProvider, tenantId, caseRecord, filedRows, principalLines ?? (await filingInterestLines(this.prisma, tenantId, caseRecord, claims, selection.kind, { ...interestInfo, itemDemands })), engine, filingDate);
    const interestLines = printsInterest && interestDemanded && !engine?.stop && !isUyapFileFormat(document!.format) ? await readInterestLines() : [];
    // Çevrilen dövizin takip öncesi faizi Türk Lirası karşılığına girer: UYAP biçiminde satır basılmaz ama kur bilgisi onunla doğrulanır
    const fxLines = async () => (interestLines.length === 0 && interestDemanded && !engine?.stop && interestInfo.fxInterestBeforeFiling && approved.has('DOVIZ_TL_IKI_DONEM') ? readInterestLines() : interestLines);
    const readOutputGates = (prints: boolean, lines: Awaited<ReturnType<typeof readInterestLines>>) => {
      if (collectionStop) throw engineStopError(collectionStop);
      if (interestDemanded) {
        assertNoInterestOnInterest(caseRecord);
        assertNoFxInterestBeforeFiling(interestInfo, approved);
        if (prints) assertEarlyStartConfirmed(caseRecord, filingDate, selection.kind);
      }
      const written = interestDemanded && !engine?.stop ? withFiledInterest({ claims, interestInfo }, lines, engine, interestSplit) : { claims, interestInfo };
      const fx = assertFilingOutput({ caseRecord, claims: written.claims, kind: selection.kind, interestInfo: written.interestInfo, demanded: interestDemanded, printsInterest: prints, engine, texts: approved });
      if (document) filed = written;
      return fx;
    };
    const outputGates = async (...args: Parameters<typeof readOutputGates>) => {
      try {
        return readOutputGates(...args);
      } catch (error) {
        throw await withoutHiddenFxAmounts(error, { prisma: this.prisma, actorUserId: actorUserId ?? document?.actorUserId ?? identityAccess?.actorUserId }, tenantId, caseId);
      }
    };
    // Takip talebinin metni onay bekliyorsa aynı alacağı taşıyan UYAP dosyası da durur
    const assertUyapTextsApproved = async () => {
      if (!interestDemanded || engine?.stop) return;
      if (interestSplit && !approved.has('FAIZ_KARMA') && !approved.has('FAIZ_KALEM_KALEM')) throw mixedInterestPendingError(mixedInterestPendingMessage(demandItems), pendingTexts(['FAIZ_KARMA']));
      const lines = await readInterestLines();
      const raw = { claims, interestInfo };
      const plan = filedInterestText({ filed: withFiledInterest(raw, lines, engine, interestSplit), raw, lines, rows: filedRows, engine, split: interestSplit }, approved);
      const missing = plan.required.filter((key) => !approved.has(key));
      if (missing.length > 0) throw textPendingError(missing);
    };
    const penaltyChecks = instrumentInfos.filter(({ type }) => type === 'CEK');
    if (document) assertPenaltyHeirsClear(claimItems, caseRecord.debtors, penaltyChecks);
    const penaltyNote = document && needsPenaltyNote(claimItems, caseRecord.debtors, penaltyChecks) ? DOCUMENT_TEXTS.CEK_TAZMINATI_SORUMLUSU.parts.note : undefined;
    const fixedTexts: DocumentTextKey[] = [...(officialTextKey ? [officialTextKey] : []), ...(penaltyNote ? (['CEK_TAZMINATI_SORUMLUSU'] as const) : [])];
    const officialPending = fixedTexts.filter((key) => document!.preview || !approved.has(key));
    let fxClaim = document ? await outputGates(printsInterest, await fxLines()) : null;
    let writtenSplit = interestSplit;
    if (interestLines.length > 0) {
      const plan = filedInterestText({ filed, raw: { claims, interestInfo }, lines: interestLines, rows: filedRows, engine, split: interestSplit }, texts);
      const pending = [...officialPending, ...new Set([...plan.required, ...plan.explanations])];
      if (document!.preview && pending.length === 0) throw noPendingTextError();
      const missing = document!.preview ? [] : [...officialPending, ...plan.required.filter((key) => !texts.has(key))];
      if (missing.length > 0) throw textPendingError(missing);
      filed = { ...filed, interestInfo: plan.info };
      writtenSplit = plan.info.written?.clause ? null : plan.split;
      if (document!.preview) previewTexts = pending;
    } else if (document?.preview) {
      if (officialPending.length === 0) throw noPendingTextError();
      previewTexts = officialPending;
    } else {
      if (printsInterest && isUyapFileFormat(document!.format)) await assertUyapTextsApproved();
      if (officialPending.length > 0) throw textPendingError(officialPending);
    }
    let outputStop: TemplateData['outputStop'];
    if (purpose === 'CASE' && totals.total > 0) {
      try {
        fxClaim = await outputGates(true, await fxLines());
        await assertUyapTextsApproved();
        if (interestDemanded) assertUyapFormatCarriesInterest(caseRecord, interestInfo, filingDate);
      } catch (error) {
        if (!(error instanceof BadRequestException)) throw error;
        const { code, message } = error.getResponse() as { code?: string; message?: string };
        outputStop = { code: code ?? 'BELGE_URETILEMEDI', message: message ?? error.message };
      }
    }

    // Soru 12-A: ödeme / icra emri, üretilmiş son takip talebinden farklı alacak yazmaz
    let filingRequest: FilingRequest | undefined;
    if (document && filingDate) {
      // UYAP biçimi faiz kalemlerini ayrı basmaz; istek bütün biçimlerde aynı kalemlerden okunur
      const requestLines = interestLines.length === 0 && interestDemanded && !engine?.stop ? await readInterestLines() : interestLines;
      const penalty = penaltyLiability(claimItems, caseRecord.debtors, penaltyChecks);
      const cambioBankruptcy = isCambioBankruptcy(classificationSource);
      filingRequest = filingRequestOf({ filed: filed.claims, rows: filedRows, lines: requestLines, kind: selection.kind, executionPath, cambioBankruptcy, courtInfo, fx: fxClaim, ...(penalty ? { liable: penalty.liable, possible: penalty.possible, unlinked: penalty.unlinked } : {}),
        ...(document.type === 'takip-talebi' || isUyapFileFormat(document.format) ? { uyapParts: { instruments: instrumentInfos.map((info, index) => ({ ...info, amount: Number(instruments[index].amount ?? 0) })), printsAll: document.format !== 'XML' } } : {}),
        ...(document.nafaka ? { nafaka: {
          ...(document.nafaka.monthly ? { aylik: caseRecord.monthlyNafakaAmount ? Number(caseRecord.monthlyNafakaAmount) : null } : {}), ...(document.nafaka.start ? { baslangic: toISO(caseRecord.nafakaStartDate) } : {}),
        } } : {}) });
      document.onRequest?.(filingRequest);
      if (document.type !== 'takip-talebi') {
        const basis = filingBasisOf({
          kind: selection.kind, executionPath, cambioBankruptcy, courtInfo, total: { amount: totals.total, currency: totals.currency }, caseRow: caseRecord, claimItems, recordedItems: caseRecord.claimItems,
          ...(penalty ? { penalty: { drawerOnly: Boolean(penaltyNote) } } : {}),
          legacyInterest: (interestDemanded && interestClause({ ...interestInfo, written: undefined }).trim()) || 'faiz istenmiyor',
        });
        await assertMatchesLastFilingRequest(
          { prisma: this.prisma, caseBalance: this.caseBalance, actorUserId: document.actorUserId ?? identityAccess?.actorUserId },
          { tenantId, caseId, filingDate, caseRecord, request: filingRequest, basis, ...(penalty ? { penaltyDebtors: penalty } : {}) },
        );
      }
    }

    // Biçimin kendi engeli, alacağın ve metnin eksiği (faiz, oran, onay) söylendikten SONRA: bütün biçimler önce aynı nedeni söyler (soru 54-A)
    if (paymentOrderPath === 'KAMBIYO' && isUyapFileFormat(document!.format)) {
      throw new BadRequestException({ code: 'ODEME_EMRI_BELGE_KODU_YOK', message: 'Kambiyo yolundaki ödeme emrinin bu biçimdeki belge kodu doğrulanmadı; belge üretilmedi. Metin, PDF ya da Word biçimini alın.' });
    }
    if (penaltyNote && isUyapFileFormat(document!.format)) throw penaltyUyapFormatError();
    // Onaylı metnin yazabildiği ayrımı UYAP biçimi taşıyamaz: metin, Word ve PDF'in de geçtiği bütün kapılardan sonra söylenir
    if (document && isUyapFileFormat(document.format) && interestDemanded) {
      if (interestSplit) throw new BadRequestException(mixedInterestUyapStop(demandItems, approved));
      assertUyapFormatCarriesInterest(caseRecord, interestInfo, filingDate);
    }

    // K-14: belgenin dayandığı hesap, bütün ret kapılarından sonra saklanır
    const usedRateIds = [...(engine?.rates.values() ?? [])].map(({ rateId }) => rateId);
    const calculationRecordId =
      document && !document.demandOnly && !document.preview && filingDate && (hasClaimItemRecords || document.type === 'takip-talebi')
        ? await keepDocumentCalculation(
            this.prisma,
            this.calculationRecords,
            { tenantId, caseId, hesapGunu: addDays(filingDate, 1), amac: document.type.toUpperCase().replace(/-/g, '_'), actorUserId: document.actorUserId ?? identityAccess?.actorUserId ?? undefined, ...(filingRequest && document.type === 'takip-talebi' ? { talep: { istek: filingRequest } } : {}) },
            ({ paraBirimleri }) => usedRateIds.every((id) => paraBirimleri.some((row) => row.donemler.some((period) => period.oranSatiriId === id))),
          )
        : undefined;

    // Y-60 (16-A): alacaklının tam numarası yalnız görevli kişinin belgesine; ötekinde maskeli + not.
    // EN SON: denetim izi yazar; ret kapılarından (para birimi, faiz oranı) önce çalışırsa üretilmeyen belge için iz kalır.
    // Belgeye yalnız TCKN / VKN sütunu taşınır; bütün biçimler bütün alacaklıları basar.
    const { clients: creditorClients, notice: draftIdentityNotice } = await protectCaseDocumentClients(
      this.prisma, this.auditService, tenantId, caseId, (caseRecord.caseClients || []).map((c: any) => c.client ?? {}),
      (client) => Object.values(effectiveClientIdentityColumns<any>(client)), identityAccess,
    );

    return withPrintableText<TemplateData>({
      fileNumber: caseRecord.fileNumber,
      filingDate,
      executionNumber: caseRecord.executionFileNumber || undefined,
      executionOffice: { name: caseRecord.executionOffice?.name || '', city: caseRecord.executionOffice?.city || '', uyapCode: caseRecord.executionOffice?.uyapCode },
      ...(documentType === 'odeme-emri' || documentType === 'icra-emri' ? { executionOfficeAccount: executionOfficeAccount(caseRecord.executionOffice) } : {}),
      ...(documentType === 'takip-talebi' && isCambioBankruptcy(classificationSource) ? { cambioBankruptcy: true as const } : {}),
      ...(draftIdentityNotice ? { draftIdentityNotice } : {}),
      creditors: creditorClients.map((client: any) => {
        const c = { client };
        // I07: yapısal ClientAddress (varsa) resmi çıktının tek kaynağıdır; yoksa legacy
        // flat kolona AÇIKÇA düşer (resolveClientAddress, §49.6 D05 Stage 1 ile uyumlu).
        const resolved = resolveClientAddress({
          address: c.client?.address,
          city: c.client?.city,
          district: c.client?.district,
          region: c.client?.region,
          postalCode: c.client?.postalCode,
          addresses: c.client?.addresses,
        });
        // K-EK-20: tür değişmiş kayıtta öteki türün numarası belgeye taşınmaz.
        const identity = effectiveClientIdentityColumns<any>(c.client ?? {});
        return {
          type: c.client?.type || 'INDIVIDUAL',
          name: c.client?.displayName || c.client?.name || '',
          identityNo: identity.tckn,
          taxNo: identity.vkn,
          // FINAL-R01 B15-6a: kayıtlı vergi dairesi resmî çıktıya taşınır (boşsa alan taşınmaz; F08 EK-4: ilçe yedeği yok).
          taxOffice: registeredTaxOffice(c.client?.taxOffice),
          address: resolved.line || undefined,
          city: resolved.city || undefined,
          district: resolved.district || undefined,
        };
      }),
      // K3-L Faz 2: veri önceki biçimi korur (`Av.Ad Soyad`; unvanı veriden bekleyen PDF/imza/UDF/XML tüketicileri
      // değişmez). Unvanı KENDİSİ ekleyen yerler formatLawyerTitled ile tek unvan üretir ('Av.Av.' kusuru).
      // İmzacı (hasSignatureAuthority / isResponsible) önce; stajyer ve kaydı pasif avukat vekil olarak yazılmaz.
      lawyers: orderLawyersForSignature(practisingCaseLawyers<any>(caseRecord.lawyers || [])).map((l: any) => ({
        name: formatLawyerTitled(`${l.lawyer?.name || ''} ${l.lawyer?.surname || ''}`),
        barNumber: l.lawyer?.barNumber || '', 
        barCity: l.lawyer?.barCity || '', 
        address: l.lawyer?.address,
        phone: l.lawyer?.phone,
        fax: l.lawyer?.fax,
        bankName: l.lawyer?.bankName,
        branchName: l.lawyer?.branchName,
        iban: l.lawyer?.iban,
      })),
      debtors: (caseRecord.debtors || []).map((d: any) => {
        // Başkasının ya da elverişsiz adres belgeye kendiliğinden girmez; uyarıyı yanıta AddressWarningInterceptor ekler
        const addr: any = effectiveDebtorAddress<any>(d, d.debtor?.debtorAddresses).address;
        const debtorAddress = addr?.street || '';
        const debtorCity = addr?.city || '';
        const debtorDistrict = addr?.district || '';
        
        return { 
          type: d.debtor?.type || 'INDIVIDUAL', 
          name: d.debtor?.displayName || d.debtor?.name || '', 
          ...debtorIdentityColumns(d.debtor),
          // FINAL-R01 B15-6a: kayıtlı vergi dairesi resmî çıktıya taşınır (boşsa alan taşınmaz; F08 EK-4: ilçe yedeği yok).
          taxOffice: registeredTaxOffice(d.debtor?.taxOffice),
          address: debtorAddress, 
          role: this.getDebtorRoleLabel(d.role),
          city: debtorCity,
          district: debtorDistrict,
        };
      }),
      ...(estateInfo ? { estateInfo } : {}),
      ...(penaltyNote ? { penaltyNote } : {}),
      claimItems: filed.claims.claimItems,
      totals: filed.claims.totals,
      interestInfo: filed.interestInfo,
      ...(itemDemands ? { itemDemands } : {}),
      ...(fxClaim ? { fxClaim } : {}),
      ...(calculationRecordId ? { calculationRecordId } : {}),
      ...(outputStop ? { outputStop } : {}),
      ...(undecidedInterest.length > 0 ? { undecidedInterest } : {}),
      ...(writtenSplit ? { interestSplit: writtenSplit } : {}),
      ...(previewTexts ? { previewTexts } : {}),
      ...(officialTextKey ? { officialTextKey } : {}),
      ...(interestOutsideItems ? { interestOutsideItems } : {}),
      ...(unwrittenClaim ? { unwrittenClaim } : {}),
      caseType: caseRecord.type || 'ILAMSIZ', 
      subCategory: caseRecord.subCategory || 'GENEL', 
      executionPath,
      ...this.selectionFields(printedSelection),
      ...(paymentOrderPath ? { paymentOrderPath } : {}),
      ...(executionOrderPath && executionOrderPath !== 'PARA' ? { executionOrderPath } : {}),
      leaseInfo,
      courtInfo,
      instrumentInfo,
      instrumentInfos,
      collateralInfo,
    });
  }

  /**
   * Y-60: alacaklı numarasını basan dosya belgeleri — takip talebi (her biçim) ile XML / UDF. Ödeme / icra emrinin metin
   * biçimleri numara basmaz: erişim izi oluşmaz, veri maskeli kalır.
   */
  private identityAccess(documentType: string, format: string, actorUserId?: string): CaseDocumentIdentityAccess | undefined {
    if (documentType !== 'takip-talebi' && format !== 'XML' && format !== 'UDF') return undefined;
    return { actorUserId, document: documentType.toUpperCase().replace(/-/g, '_'), format };
  }

  /**
   * Takip talebinin istediği faiz (UYAP çıktısıyla karşılaştırma için). Belgeyi üreten veriyle aynıdır; belge ÜRETMEZ,
   * kimlik erişim izi yazmaz.
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * ///  - UyapExportService.validateCaseForExport(), UyapXmlService.getCaseDataForExchange()
   * /// </remarks>
   */
  async getTakipTalebiInterestClaim(caseId: string, tenantId: string, actorUserId?: string): Promise<TakipTalebiInterestClaim> {
    const data = await this.getCaseData(caseId, tenantId, undefined, 'CASE', actorUserId);
    const recorded = (await this.prisma.case.findFirst({ where: { id: caseId, tenantId }, select: { claimItems: true, dues: true } })) ?? {};
    const demanded = data.interestInfo.demanded !== false;
    const undecided = data.undecidedInterest ?? [];
    return {
      ...this.interestClaimOf(recorded, data, demanded, undecided.length > 0 || data.interestOutsideItems),
      undecided,
      ...(data.interestOutsideItems ? { outsideItems: true } : {}),
      ...(data.unwrittenClaim ? { unwrittenClaim: data.unwrittenClaim } : {}),
      ...(data.interestSplit ? { awaitsSplitSentence: mixedInterestUyapStop(filingRows(recorded).map(demandItemOf), await readApprovedTexts(this.prisma, tenantId)) } : {}),
      ...(data.interestInfo.rateStop ? { rateStop: data.interestInfo.rateStop } : {}),
      unverifiedCodes: this.unverifiedCodesOf(demanded, data.interestInfo, filingRows(recorded).map(demandItemOf)),
      ...(data.outputStop ? { belgeEngeli: data.outputStop } : {}),
    };
  }

  /** UYAP karşılaştırması için: oran bulunamazsa durmaz, oranı boş (bilinen türüyle) döner; iki çıktıyı da oran kapısı durdurur. */
  private async withoutRate(resolve: () => Promise<TemplateInterestInfo>): Promise<TemplateInterestInfo> {
    try {
      return await resolve();
    } catch (error) {
      if (!(error instanceof InterestRateUnavailableError)) throw error;
      const code = error.context.interestType ?? undefined;
      const { message } = error.toHttp('Belge üretilmedi').getResponse() as { message: string };
      return { ...INTEREST_NOT_RESOLVED, rateStop: message, type: (code && (EXPECTED_LEGACY_MIRROR[code] ?? code)) ?? '', ...(code ? { interestTypeCode: code } : {}) };
    }
  }

  /** UYAP kodu doğrulanmamış istenen faizler (soru 22-A): kalem kayıtları ve hesap motorunun çözdüğü türler. */
  private unverifiedCodesOf(demanded: boolean, info: TemplateInterestInfo, items: readonly InterestDemandItem[]): string[] {
    const resolved = [info, ...(info.components ?? [])].map(({ interestTypeCode }) => ({ type: 'PRINCIPAL', interestTypeCode }));
    return unverifiedInterestCodes(demanded, info.type, [...items, ...resolved]);
  }

  /**
   * Fark kapısının (soru 23-A) takip talebi tarafı: tür, oran ve başlangıç belgeye basılan faizin (`interestInfo`) kendisidir. Tür,
   * kalemlerde yazılı ad aynı türü gösteriyorsa o adla söylenir. `incomplete`: eksik bilgi önce kendi nedeniyle söylenecek.
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  ///  - getCaseData() (belge kapısı), getTakipTalebiInterestClaim() (UYAP yolları)
  /// </remarks>
  private interestClaimOf(
    record: { claimItems?: any[] | null; dues?: any[] | null },
    { interestInfo: info, itemDemands, filingDate, totals }: Pick<TemplateData, 'interestInfo' | 'itemDemands' | 'filingDate' | 'totals'>,
    demanded: boolean,
    incomplete = false,
    itemized = false,
    stopDetail: object = {},
  ): TakipTalebiInterestClaim {
    const demanding = filingRows(record).filter((row) => itemDemandsInterest(demandItemOf(row)));
    const only = <T>(values: readonly T[]): T | undefined => (new Set(values).size === 1 ? values[0] : undefined);
    // Bir kısmı faizsiz dosyada tek bileşen vardır; iki bileşen farklı tür / oran demektir
    const source = info.components?.length === 1 ? info.components[0] : info;
    const starts =
      info.startsFrom === 'VADE' ? demanding.map((row) => interestDay(row.dueDate)) : info.startsFrom === 'DATES' ? (info.startDates ?? []).map(({ date }) => date) : [filingDate || null];
    if (!incomplete && demanded && !itemized && !itemDemandsWritable(info)) {
      throw new BadRequestException({ code: INTEREST_NOT_COMPARABLE_CODE, message: INTEREST_NOT_COMPARABLE_MESSAGE, ...stopDetail });
    }
    const code = source.interestTypeCode;
    const nameOf = (own: InterestTypeCode, written: string | null | undefined) => {
      const mapped = written ? tryMapInterestTypeString(written) : null;
      return mapped?.ok && mapped.code === own ? written! : (EXPECTED_LEGACY_MIRROR[own] ?? own);
    };
    const demandOf = (row: any): ItemDemand | undefined => {
      const own = demanded ? itemDemands?.find(({ claimItemId }) => claimItemId === row.id) : undefined;
      return own && { type: nameOf(own.interestTypeCode, row.interestType), rate: own.rate, startDate: own.startDate };
    };
    return {
      demanded,
      type: code ? nameOf(code, only(demanding.map((row) => row.interestType as string | null))) : info.type,
      rate: source.rate ?? null,
      startDate: only(starts) ?? null,
      currency: totals.currency,
      principal: totals.principal,
      sideTotal: totals.total - totals.principal,
      ...(info.onTlEquivalent ? { onTlEquivalent: true as const } : {}),
      ...takipTalebiItems(record, demandOf),
    };
  }

  /**
   * Fark kapısı; fark kaydedilir. Hesap motoru faizi eksik ya da çelişkili kayıt yüzünden hesaplayamıyorsa fark bunun sonucudur: kullanıcıya
   * asıl neden söylenir, belge yine çıkmaz.
   */
  /// <remarks>Çağrıldığı yerler: TemplateEngineService.getCaseData().</remarks>
  private async assertSettledOrCause(caseId: string, tenantId: string, claim: TakipTalebiInterestClaim, engineStop: string | null | undefined, claimItems: ReadonlyArray<{ interestAccrualStatus?: unknown; interestTypeCode?: unknown; description?: string | null }>): Promise<void> {
    try {
      await this.dispute?.assertSettled(caseId, tenantId, claim);
    } catch (error) {
      const code = error instanceof BadRequestException ? (error.getResponse() as { code?: string }).code : undefined;
      if (code === DISPUTE_DIFFERENCE_CODE && engineStop && engineStop !== SEE_ACCOUNT_SUMMARY) throw engineStopError(engineStop);
      const untyped = code === DISPUTE_DIFFERENCE_CODE ? claimItems.find((item) => item.interestAccrualStatus === 'ACCRUES' && !item.interestTypeCode) : undefined;
      if (untyped && onlyMissingTypeOnUyap(((error as BadRequestException).getResponse() as { farklar?: InterestDifference[] }).farklar ?? [])) {
        throw engineStopError(`"${untyped.description || 'Alacak kalemi'}" kaleminde faiz isteniyor ama faiz türü seçilmemiş. Alacak kaleminde faiz türünü seçin.`);
      }
      throw error;
    }
  }

  /** UYAP yollarının fark kapısı (soru 23-A): fark kaydedilir; takip talebi de aynı kayıtla durur. */
  /// <remarks>
  /// Çağrıldığı yerler:
  ///  - UyapExportService.validateCaseForExport(), UyapXmlService.assertInterestMatchesTakipTalebi()
  /// </remarks>
  async settleTakipUyap(caseId: string, tenantId: string, claim: TakipTalebiInterestClaim): Promise<{ farklar: InterestDifference[]; engel: { code: string; message: string } | null }> {
    if (!this.dispute) return { farklar: [], engel: claim.belgeEngeli ?? null };
    const { farklar, durum } = await this.dispute.settleCurrent(caseId, tenantId, claim);
    return { farklar, engel: disputeMessage(durum, farklar) ?? claim.belgeEngeli ?? null };
  }

  /** Takip talebini bu servisten almayan yollar (eski belge uçları) için kod (22-A) ve fark (23-A) kapısı. */
  /// <remarks>
  /// Çağrıldığı yerler:
  ///  - DocumentService.generateUyapXml()
  /// </remarks>
  async assertTakipUyapSettled(caseId: string, tenantId: string): Promise<void> {
    const stop = await this.readTakipOutputStop(caseId, tenantId, undefined, true);
    if (stop) throw new BadRequestException(stop);
  }

  /** Fark kapısını (`uyapFile` ise kod kapısını da) uygular; takip talebinin kalan çıktı engelini (hesap motoru, kur bilgisi) atmaz, döner. */
  /// <remarks>
  /// Çağrıldığı yerler:
  ///  - assertTakipUyapSettled(), DocumentTemplateService.generateDocument()
  /// </remarks>
  async readTakipOutputStop(caseId: string, tenantId: string, actorUserId?: string, uyapFile = false): Promise<{ code: string; message: string } | null> {
    const claim = await this.getTakipTalebiInterestClaim(caseId, tenantId, actorUserId);
    if (claim.outsideItems) throw interestOutsideError();
    if (claim.undecided?.length) throw interestUndecidedError(claim.undecided); // soru 69-A: eksik bilgi, farktan önce kalem adıyla söylenir
    if (uyapFile) assertInterestCodesVerified(claim.unverifiedCodes ?? []); // soru 10-B: kayıtlı Word / PDF şablonu kodu beklemez
    await this.dispute?.assertSettled(caseId, tenantId, claim);
    assertClaimFullyWritten(claim.unwrittenClaim);
    return claim.belgeEngeli ?? null;
  }

  /**
   * Kayıtlı ödeme / icra emri şablonu dosyanın kendi emriyle birlikte durur (soru 12-A, 23-A): son takip talebinden farklı alacakta hata
   * verir, emrin öteki engelini döner. Hesap kaydı ve kimlik erişim izi bırakmaz.
   */
  /// <remarks>Çağrıldığı yerler: DocumentTemplateService.generateDocument().</remarks>
  async readOrderOutputStop(caseId: string, tenantId: string, type: 'odeme-emri' | 'icra-emri', actorUserId?: string, nafaka?: PrintedNafaka): Promise<HttpException | null> {
    try {
      await this.getCaseDataForOfficialTotals(caseId, tenantId, type, 'TEXT', undefined, actorUserId, true, { nafaka });
      return null;
    } catch (error) {
      if (!(error instanceof HttpException) || error.getStatus() >= 500 || (error.getResponse() as { code?: string }).code === FILING_REQUEST_CHANGED_CODE) throw error;
      return error;
    }
  }

  /**
   * Dosyanın takip talebine bugün basılacak istek; kayıtlı takip talebi şablonunun hesap kaydında saklanır. İstek okunamıyorsa neden hata
   * olarak döner ve şablon da üretilmez: isteği saklanmamış talep sonraki emirle karşılaştırılamaz. Hesap kaydı ve kimlik erişim izi bırakmaz.
   */
  /// <remarks>Çağrıldığı yerler: DocumentTemplateService.prepareVariablesFromCase() → kayıtlı takip talebi şablonu.</remarks>
  async readFilingRequest(caseId: string, tenantId: string, actorUserId?: string, nafaka?: PrintedNafaka): Promise<FilingRequest | undefined> {
    let request: FilingRequest | undefined;
    await this.getCaseDataForOfficialTotals(caseId, tenantId, 'takip-talebi', 'TEXT', undefined, actorUserId, true, { onRequest: (own) => { request = own; }, nafaka });
    return request;
  }

  /** Metin belgede not başa yazılır (PDF / Word / XML / UDF kendi yerinde gösterir). */
  withIdentityNotice(doc: GeneratedDocument, data: TemplateData): GeneratedDocument {
    return data.draftIdentityNotice ? { ...doc, content: `${data.draftIdentityNotice}\n\n${doc.content}` } : doc;
  }

  /**
   * RESMÎ ÇIKTI RET KAPISI (owner kararı 2026-10-03, "KARMA PARA BİRİMLİ BELGE: B"): dosya kaydından belge üreten HER yol
   * veriyi buradan alır. Belgeye basılacak toplam (tutar + para birimi etiketi) geçerli tek tutar değilse — karma para
   * birimi, para birimi kayıtlı olmayan kalem, ya da toplam etiketinin kalemlerin para birimiyle uyuşmaması — belge
   * ÜRETİLMEZ: 400 + neden. Kapı format seçiminden ÖNCE olduğu için PDF / Word / XML / UDF / metin / merkezi uç ile
   * atlanamaz. Tutar çevrilmez; tek para birimli geçerli dosyada hiçbir şey değişmez. GEÇİCİ korumadır.
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * ///  - generateTakipTalebiFromCase() / generateOdemeEmriFromCase() / generateIcraEmriFromCase()  → etiket = dosya para birimi
   * ///  - generatePdfFromCase() / generateWordFromCase() / generateUdfFromCase() / generateXmlFromCase() → etiket = dosya para birimi
   * ///  - readFilingRequest() → belge üretmez; kayıtlı takip talebi şablonunun saklayacağı istek
   * ///  - generateDocumentFromCase() → merkezi üretim (önbellek aramasından ÖNCE)
   * ///  - generateItirazinIptaliFromCase() / generateTasarrufunIptaliFromCase() / generateDolandiricilikSucDuyurusuFromCase()
   * ///    → etiket = şablondaki sabit "TL"
   * /// </remarks>
   */
  private async getCaseDataForOfficialTotals(
    caseId: string,
    tenantId: string | undefined,
    label: CaseDocumentType | 'PETITION',
    format: DocumentFormat,
    identityAccess?: CaseDocumentIdentityAccess,
    actorUserId?: string,
    demandOnly = false,
    stored: Pick<Extract<CaseDataPurpose, object>, 'onRequest' | 'nafaka'> = {},
  ): Promise<TemplateData> {
    // Zorunlu bilgi denetimi (ilam) yalnız takip belgelerinde; dava dilekçeleri bu bilgileri basmaz
    return await this.getCaseData(caseId, tenantId, identityAccess, label === 'PETITION' ? label : { type: label, format, actorUserId, demandOnly, ...stored });
  }

  private assertTotalsCurrencyValid(
    caseId: string,
    claimItems: TemplateData['claimItems'],
    totalsCurrency: string,
    label: 'CASE' | 'PETITION',
  ): void {
    const status = buildTemplateTotalsCurrencyStatus(
      claimItems,
      label === 'PETITION' ? { paraBirimi: 'TRY', kaynak: 'SABIT_TL' } : { paraBirimi: totalsCurrency, kaynak: 'DOSYA_PARA_BIRIMI' },
    );
    if (!status.toplamGosterilebilir) {
      // Günlükte yalnız kimlik ve kodlar (tutar / ad yok)
      this.logger.warn(
        `[TotalsCurrency] resmi cikti reddedildi: case=${caseId} durum=${status.durum} etiket=${status.toplamEtiketi.paraBirimi} paraBirimleri=${status.paraBirimleri.join(',')}`,
      );
      throw templateTotalsCurrencyRejection(status);
    }
  }

  /** Sorgu metninden gelen belge türü: tanınmayan değer üreticilerde takip talebi sayılır; kapı da aynı türü denetler. */
  private knownDocumentType(documentType: string): CaseDocumentType {
    return documentType === 'odeme-emri' || documentType === 'icra-emri' ? documentType : 'takip-talebi';
  }

  private getInstrumentInfos(data: TemplateData): TemplateInstrumentInfo[] {
    if (data.instrumentInfos?.length) return data.instrumentInfos;
    return data.instrumentInfo ? [data.instrumentInfo] : [];
  }

  /** Biçimli PDF / Word takip talebinin 4. madde cümlesi. Faiz istenip oran yoksa belge kurulmaz: oran uydurulmaz. */
  private claimSentence(data: TemplateData): string {
    const total = `${this.formatMoney(data.totals.total)} ${this.getCurrencySymbol(data.totals.currency)}`;
    const reserved = '(Fazlaya dair ve faiz oranlarındaki artıştan doğan talep hakkımız saklıdır)';
    // Nafakada metin biçimiyle aynı istek: birikmiş alacakla birlikte işleyecek aylar da istenir
    const text = this.interestText(
      data.proceedingSelection?.kind === 'NAFAKA'
        ? `tutarındaki birikmiş nafaka alacağının icra gideri, vek.ücr.{{interestInfo.clause}} ile tahsili ve devam eden aylık nafaka bedellerinin tahsili talebidir.{{interestInfo.statement}} ${reserved}`
        : `tutarındaki alacağın icra gideri, vek.ücr.{{interestInfo.clause}} ile tahsili talebidir.{{interestInfo.statement}} ${reserved} TBK. 100.mad. gereğince kısmi ödemeler öncelikle işlemiş faiz, masraf ve fer'ilere mahsup edilecektir.`,
      data,
    );
    return `${total} ${text}${data.penaltyNote ? ` ${data.penaltyNote}` : ''}`;
  }

  /**
   * Şablon metnindeki faiz yerlerini doldurur; bütün biçimlerin tek cümle kaynağı. Faiz istenmiyorsa istek cümleden çıkar (soru 6-A),
   * karma dosyada faizli ve faizsiz kısım ayrı yazılır (soru 53-A), faizi çözülmemiş veriyle cümle kurulmaz.
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - renderTemplate() (metin biçimleri), claimSentence() (PDF / Word)
  /// </remarks>
  private interestText(text: string, data: TemplateData): string {
    if (text.search(CLAUSE_MARK) < 0) return text;
    const info = data.interestInfo;
    const statement = () => interestStatement(info);
    if (info.demanded === false || info.accrual === 'NO_INTEREST' || info.accrual === 'NO_PRINCIPAL') {
      return withoutInterestDemand(text.replace(CLAUSE_MARK, REMOVED_CLAUSE)).replace(STATEMENT_MARK, statement);
    }
    if (info.accrual === 'NOT_RESOLVED' || !info.description) throw interestRateUnverifiedError();
    return this.splitSentence(text.replace(CLAUSE_MARK, () => interestClause(info)), data).replace(STATEMENT_MARK, statement);
  }

  /**
   * Ödeme ve icra emrine yazılan faiz isteği: takip talebinin tutarı, faiz cümlesi ve kayıtlı ödeme talebi. Faiz istenmiyorsa boştur;
   * nafakada devam eden aylar da istendiği için cümle her durumda yazılır.
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - renderTemplate() (ödeme ve icra emri şablonları)
  /// - paymentOrderDemandOf() → eski ödeme emri PDF'i
  /// </remarks>
  private claimDemand(data: TemplateData): string {
    const alimony = data.proceedingSelection?.kind === 'NAFAKA';
    if (!alimony && (data.interestInfo.demanded === false || ['NO_INTEREST', 'NO_PRINCIPAL'].includes(String(data.interestInfo.accrual)))) return '';
    const text = this.interestText(
      `tutarındaki ${alimony ? 'birikmiş nafaka alacağının' : 'alacağın'} icra gideri, vek.ücr.{{interestInfo.clause}} ile tahsili${alimony ? ' ve devam eden aylık nafaka bedellerinin tahsili' : ''} talebidir.{{interestInfo.statement}}`,
      data,
    );
    return `Alacaklının takip talebindeki isteği: ${this.formatMoney(data.totals.total)} ${this.getCurrencySymbol(data.totals.currency)} ${text}`;
  }

  /** Dosyanın ödeme emrine yazılacak faiz isteği, takip talebinin tutarları ve terekede mirasçılar; ödeme emrinin bütün kapılarından geçer. */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DocumentService.generatePaymentOrder() → GET /documents/case/:caseId/payment-order
  /// </remarks>
  async paymentOrderDemandOf(caseId: string, tenantId?: string, actorUserId?: string): Promise<{ demand: string; amounts: PrintedClaimAmounts; heirs: Array<{ name: string; address: string }> }> {
    const data = await this.getCaseDataForOfficialTotals(caseId, tenantId, 'odeme-emri', 'TEXT', undefined, actorUserId, true);
    const { currency, principal, interest, fees, total } = data.totals;
    return { demand: [this.claimDemand(data), data.penaltyNote].filter(Boolean).join('\n\n'), amounts: { currency, principal, interest, expenses: fees, total }, heirs: data.estateInfo?.heirs ?? [] };
  }

  /** Karma dosyada faizli ve faizsiz kısım ayrı yazılır (soru 53-A); öteki dosyanın cümlesi aynen kalır. Ayrılamayan cümle basılmaz. */
  private splitSentence(text: string, data: TemplateData): string {
    if (!data.interestSplit) return text;
    const currency = this.getCurrencySymbol(data.totals.currency);
    const split = withSplitInterestSentence(text, data.interestSplit, (amount) => `${this.formatMoney(amount)} ${currency}`);
    if (split === text) throw mixedInterestPendingError();
    return split;
  }

  /** Takip talebinin 9. maddesi: kambiyo senetlerine özgü yol adıyla yazılır (İİK m. 167). */
  /// <remarks>Çağrıldığı yerler: replaceVariables(), generateTakipTalebiPdfFormatted(), generateTakipTalebiWordFormatted().</remarks>
  private requestPathLabel(data: TemplateData): string {
    const kind = data.proceedingSelection?.kind;
    return executionPathLabel(data.executionPath, Boolean(data.cambioBankruptcy) || kind === 'KAMBIYO_CEK' || kind === 'KAMBIYO_SENET');
  }

  /** Takip talebinin 8. maddesindeki senet / çek satırları; Word ve PDF aynı metni basar. */
  /// <remarks>Çağrıldığı yerler: generateTakipTalebiPdfFormatted(), generateTakipTalebiWordFormatted(), renderTemplate() (checkLines).</remarks>
  private formatTakipTalebiInstrumentText(data: TemplateData): string {
    const instrumentInfos = this.getInstrumentInfos(data);
    const isMultiInstrument = instrumentInfos.length > 1;

    return instrumentInfos.map(instrument => {
      const amountAndCurrency = isMultiInstrument && instrument.amount
        ? `${instrument.amount} ${this.getCurrencySymbol(instrument.currency || data.totals.currency)}`
        : `${this.formatMoney(data.totals.principal)} ${this.getCurrencySymbol(data.totals.currency)}`;

      const number = instrument.instrumentNo || instrument.serialNo;
      if (instrument.type === 'CEK') {
        const bankText = `${instrument.bankName || ''} ${instrument.branchName || ''}`;
        return [
          `${amountAndCurrency} ÇEK ALACAĞI`,
          ...(number ? [`Çek No: ${number}`] : []),
          ...(bankText.trim() ? [`Banka: ${bankText}`] : []),
          ...(instrument.issueDate ? [`Düzenleme Tarihi: ${this.formatDate(instrument.issueDate)}`] : []),
          ...(instrument.presentationDate ? [`İbraz Tarihi: ${this.formatDate(instrument.presentationDate)}`] : []), // ibraz edilmemiş çekte satır yoktur
        ].join('\n');
      }

      return `${amountAndCurrency} SENET/BONO ALACAĞI${number ? `\nSenet No: ${number}` : ''}\nVade Tarihi: ${instrument.dueDate ? this.formatDate(instrument.dueDate) : ''}\nDüzenleme Tarihi: ${instrument.issueDate ? this.formatDate(instrument.issueDate) : ''}`;
    }).join('\n\n');
  }
  
  private getDebtorRoleLabel(role: string): string {
    // K3-L Faz 2: DebtorRole enum'una göre (eski anahtarlar enum'da yoktu → ham kod basılıyordu)
    return getDebtorRoleLabelFromEnum(role);
  }

  /**
   * Taslak belgenin TEK normalize edilmiş verisi: kalemler ve toplamlar sunucuda kurulur, bütün biçimler (metin, Word, PDF, XML,
   * UDF) bu sonucu basar. Faiz de burada çözülür: istemcinin gönderdiği oran ve faiz metni kullanılmaz (kullanıcının yazdığı
   * sabit / sözleşme oranı hariç). Belge üreten bütün taslak yolları ÖNCE bunu çağırır (denetim izi yazılmadan).
   *
   * <remarks>Çağrıldığı yerler: TemplateEngineController taslak POST uçları (takip talebi, ödeme emri, icra emri).</remarks>
   */
  async resolveDraftInterest(data: TemplateData, tenantId: string, documentType: CaseDocumentType = 'takip-talebi', format?: DocumentFormat): Promise<TemplateData> {
    const draft = this.normalizeClientDraft(data);
    // Kayıtlı dosyanın tereke ve tazminat kapısı taslakta da geçerlidir (D04-Y09)
    if (draft.debtors.some(({ type }) => String(type) === 'ESTATE')) throw isUyapFileFormat(format) ? estateUyapFormatError() : draftEstateError();
    const { totals, claimItems, proceedingSelection } = draft;
    const checkDebtors = (data.cekFormationPreview?.debtors ?? []).map(({ tempId, role, avalForTempId }) => ({ debtorId: tempId, role, avalForDebtorId: avalForTempId }));
    assertPenaltyHeirsClear(claimItems, checkDebtors);
    if (needsPenaltyNote(claimItems, checkDebtors) || (hasCheckPenaltyItem(claimItems) && checkDebtors.length < draft.debtors.length)) {
      if (isUyapFileFormat(format)) throw penaltyUyapFormatError();
      draft.penaltyNote = DOCUMENT_TEXTS.CEK_TAZMINATI_SORUMLUSU.parts.note;
    }
    const demanded = data.interestInfo?.demanded !== false;
    const requested = demanded ? (data.interestInfo ?? {}) : { type: 'NO_INTEREST' };
    const interestInfo = await stopWithoutRate(async () => {
      const date = toTurkeyCalendarDay(String(data.filingDate ?? ''));
      if (!date) throw new InterestRateUnavailableError('INVALID_DATE');
      const items = draftInterestResolution(requested, totals.principal || totals.total - totals.interest, totals.currency);
      const info = await resolveTemplateInterest(items, { tenantId, date }, this.rateProvider);
      if (info.accrual !== 'ACCRUES') return { ...info, demanded: false };
      return { ...info, ...claimedInterestStart(items, date, claimsInterestBeforeFiling(proceedingSelection!.kind, claimItems)) };
    });
    // Soru 10-B: UYAP kodu doğrulanmamış faizi isteyen taslağın yalnız XML / UDF biçimi durur
    if (isUyapFileFormat(format)) assertInterestCodesVerified(this.unverifiedCodesOf(demanded, interestInfo, []));
    if (documentType === 'takip-talebi' && format === 'TEXT' && proceedingSelection!.kind === 'KAMBIYO_CEK') assertDraftPenaltyWritten(claimItems, draft.draftPenaltyNotice ?? (draft.draftExcludedItems?.length ? DRAFT_EXCLUDED_PENALTY_NOTICE : undefined));
    const resolved: TemplateData = documentType === 'takip-talebi' ? { ...draft, interestInfo, executionPath: filingExecutionPath(draftPaymentOrderSource(data)), ...(isCambioBankruptcy(draftPaymentOrderSource(data)) ? { cambioBankruptcy: true as const } : {}) } : { ...draft, interestInfo };
    const texts = this.draftTextsOf(resolved, documentType);
    if (texts.length === 0) return resolved;
    const approved = await readApprovedTexts(this.prisma, tenantId);
    const pending = texts.filter((key) => !approved.has(key));
    if (pending.length === 0) return resolved;
    if (isUyapFileFormat(format)) throw textPendingError(pending);
    return { ...resolved, previewTexts: pending };
  }

  /** Taslağın basacağı, onaya bağlı metinler; onaysız olan varsa taslak "ONAY BEKLEYEN TASLAK" ibaresiyle çıkar. */
  /// <remarks>Çağrıldığı yerler: TemplateEngineService.resolveDraftInterest().</remarks>
  private draftTextsOf(data: TemplateData, documentType: CaseDocumentType): DocumentTextKey[] {
    const selection = this.resolveSelection(data);
    const { startsFrom, startDates = [] } = data.interestInfo ?? {};
    return [
      ...(documentType === 'odeme-emri' ? [`ODEME_EMRI_${resolvePaymentOrderPath(draftPaymentOrderSource(data), selection)}` as const] : []),
      ...(documentType === 'icra-emri' ? [selection.kind === 'NAFAKA' ? ('ICRA_EMRI_NAFAKA' as const) : ('ICRA_EMRI_PARA' as const)] : []),
      ...(data.penaltyNote ? (['CEK_TAZMINATI_SORUMLUSU'] as const) : []),
      ...(startsFrom === 'VADE' ? (['TASLAK_ISLEMIS_FAIZ'] as const) : []),
      ...(startsFrom === 'DATES' && new Set(startDates.map(({ date }) => date)).size > 1 ? (['FAIZ_VADELERI_FARKLI'] as const) : []),
    ];
  }

  /** Kaydedilmemiş taslağın metnine onay ibaresini ekler; dosya belgesinde metin onaysızsa buraya hiç gelinmez. */
  /// <remarks>Çağrıldığı yerler: generateTakipTalebi(), generateOdemeEmri(), generateIcraEmri().</remarks>
  private markedDraft(document: GeneratedDocument, data: TemplateData): GeneratedDocument {
    return data.isDraft && data.previewTexts ? { ...document, content: `${PREVIEW_NOTICE}\n\n${document.content}` } : document;
  }

  /** Toplamın altına yazılan döviz satırları ve taslak notları; TL dosyanın belgesinde ve dilekçede boştur. */
  private fxLines(data: TemplateData): string[] {
    if (data.fxClaim) return fxClaimLines(data.fxClaim, data.totals.currency);
    if (!data.isDraft) return [];
    return [...(isForeignCurrency(data.totals.currency) ? [DRAFT_FX_NOTICE] : []), ...(data.interestInfo?.startsFrom === 'VADE' ? [DRAFT_ACCRUED_INTEREST_NOTICE] : [])];
  }

  private renderTemplate(template: any, data: TemplateData): string {
    const fxLines = this.fxLines(data);
    const source: string = fxLines.length > 0 ? template.content.replace(TOTAL_LINE, (line: string) => `${line}\n${FX_MARK}`) : template.content;
    let content = this.interestText(source, data);
    if (content.includes(DEMAND_LINE)) {
      const demand = [this.claimDemand(data), data.penaltyNote].filter(Boolean).join('\n\n');
      content = content.replace(DEMAND_LINE, () => (demand ? `\n\n${demand}` : ''));
    } else if (data.penaltyNote) {
      content = content.replace(/mahsup edilecektir\./, (end) => `${end} ${data.penaltyNote}`);
    }
    if (data.penaltyNote && !content.includes(data.penaltyNote)) throw new BadRequestException({ code: 'SABLON_ALANI_BOS_KALDI', message: 'Belgede çek tazminatının kimden istendiğinin yazılacağı yer bulunamadı. Belge hazırlanmadı; bu durumu yazılım destek kişisine bildirin.' });
    content = this.replaceVariables(content, data);
    content = this.processLoops(content, data).replace(FX_MARK, () => fxLines.join('\n'));
    const pledge = data.collateralInfo?.lines ?? [];
    content = content.replace(PLEDGE_MARK, () => (pledge.length > 0 ? `\n\nREHİN BİLGİSİ   :\n${pledge.map((line) => `  ${line}`).join('\n')}` : ''));
    if (pledge.length > 0) content = content.replace(PLEDGE_HEADING, (_match, heading: string) => `${heading}\n\n${pledge.join('\n')}\n`);
    const heirs = data.estateInfo?.heirs ?? [];
    if (heirs.length > 0) {
      const withoutHeirs = content;
      content = content.replace(/^(3-Takip terekeye [^\n]*:)\n/m, (_match, heading: string) => `${heading}\n\n${heirs.map(({ name, address }) => `${name}\n${address}`).join('\n\n')}\n`);
      // Ödeme ve icra emrinde ayrı madde yoktur: mirasçılar borçlunun hemen altına yazılır (İİK m. 60/1, m. 58/2-2)
      if (content === withoutHeirs) content = content.replace(/^(?=(?:ALACAĞIN TUTARI|DAYANAK İLAM|NAFAKA ALACAĞI) +:)/m, () => `MİRASÇILAR      :\n${heirs.map(({ name, address }, index) => `  ${index + 1}. ${name}\n     Adres: ${address}`).join('\n')}\n\n`);
      if (content === withoutHeirs) throw new BadRequestException({ code: 'SABLON_ALANI_BOS_KALDI', message: 'Belgede mirasçıların yazılacağı yer bulunamadı. Belge hazırlanmadı; bu durumu yazılım destek kişisine bildirin.' });
    }
    if (/\{\{|\}\}/.test(content)) {
      throw new BadRequestException({ code: 'SABLON_ALANI_BOS_KALDI', message: 'Belgede doldurulamayan alan kaldı. Belge hazırlanmadı; bu durumu yazılım destek kişisine bildirin.' });
    }
    return content;
  }

  /** Birden çok alacaklı varsa şablondaki alacaklı bölümü her biri için yinelenir. */
  /// <remarks>Çağrıldığı yerler: TemplateEngineService.replaceVariables().</remarks>
  private expandCreditors(content: string, creditors: TemplateData['creditors']): string {
    if (creditors.length < 2) return content;
    const numbers = (c: TemplateData['creditors'][number], id: string, tax: string) => `${c.identityNo ? ` (${id}${c.identityNo})` : ''}${c.taxNo ? ` (${tax}${c.taxNo})` : ''}`;
    const indented = (head: string, body: (c: TemplateData['creditors'][number], pad: string) => string) =>
      creditors.map((c, index) => `${index === 0 ? head : ' '.repeat(head.length)}${body(c, ' '.repeat(head.length))}`).join('\n');
    return content
      .replace(/^\{\{creditor\.name\}\}\{\{#if creditor\.identityNo\}\}[^\n]*\n\{\{creditor\.address\}\}$/gm, () => creditors.map((c) => `${c.name}${numbers(c, 'T.C.Kimlik No:', 'Vergi No:')}\n${c.address ?? ''}`.trimEnd()).join('\n\n'))
      .replace(/^(MÜŞTEKİ +: )\{\{creditor\.name\}\}[^\n]*\n +\{\{creditor\.address\}\}$/gm, (_match, head: string) => indented(head, (c, pad) => `${c.name}${numbers(c, 'TCKN: ', 'VKN: ')}\n${pad}${c.address ?? ''}`))
      .replace(/^(ALACAKLI +: )\{\{creditor\.name\}\}\n +Adres: \{\{creditor\.address\}\}$/gm, (_match, head: string) => indented(head, (c, pad) => `${c.name}\n${pad}Adres: ${c.address ?? ''}`))
      .replace(/^(ALACAKLI +: )\{\{creditor\.name\}\}$/gm, (_match, head: string) => indented(head, (c) => c.name));
  }

  private replaceVariables(source: string, data: TemplateData): string {
    let content = this.expandCreditors(source, data.creditors);
    content = content.replace(/\{\{checkLines\}\}/g, () => this.formatTakipTalebiInstrumentText(data) || `${this.formatMoney(data.totals.principal)} ${this.getCurrencySymbol(data.totals.currency)} ${data.proceedingSelection?.kind === 'KAMBIYO_SENET' ? 'SENET/BONO' : 'ÇEK'} ALACAĞI`);
    content = content.replace(/\{\{fileNumber\}\}/g, () => data.fileNumber || '');
    content = content.replace(/\{\{executionNumber\}\}/g, () => data.executionNumber || BLANK_EXECUTION_NUMBER);
    content = content.replace(/\{\{filingDate\}\}/g, () => this.formatDate(data.filingDate));
    content = content.replace(/\{\{executionOffice\.title\}\}/g, () => executionOfficeTitle(data.executionOffice));
    const { bank, iban } = data.executionOfficeAccount ?? executionOfficeAccount();
    content = content.replace(/\{\{executionOffice\.account\}\}/g, () => `${bank}\n                  IBAN: ${iban}`);
    content = content.replace(/\{\{executionOffice\.name\}\}/g, () => data.executionOffice.name);
    content = content.replace(/\{\{executionOffice\.city\}\}/g, () => data.executionOffice.city);
    content = content.replace(/\{\{totals\.principal\}\}/g, () => this.formatMoney(data.totals.principal));
    content = content.replace(/\{\{totals\.interest\}\}/g, () => this.formatMoney(data.totals.interest));
    content = content.replace(/\{\{totals\.fees\}\}/g, () => this.formatMoney(data.totals.fees));
    content = content.replace(/\{\{totals\.total\}\}/g, () => this.formatMoney(data.totals.total));
    content = content.replace(/\{\{totals\.currency\}\}/g, () => this.getCurrencySymbol(data.totals.currency));
    if (data.creditors.length > 0) {
      content = content.replace(/\{\{creditor\.name\}\}/g, () => data.creditors[0].name);
      content = content.replace(/\{\{creditor\.identityNo\}\}/g, () => data.creditors[0].identityNo || '');
      content = content.replace(/\{\{creditor\.taxNo\}\}/g, () => data.creditors[0].taxNo || '');
      content = content.replace(/\{\{creditor\.address\}\}/g, () => data.creditors[0].address || '');
    }
    const clear = (prefix: string) => { content = content.replace(new RegExp(`\\{\\{${prefix}\\.[a-zA-Z]+\\}\\}`, 'g'), ''); };
    if (data.creditors.length === 0) clear('creditor');
    if (data.debtors.length === 0) clear('debtor');
    if (!data.lawyers[0]?.name) {
      // Vekil yoksa vekil satırı ve imza yerindeki vekil adı hiç basılmaz
      content = content.replace(/\n?\nVEKİLİ +: Av\. \{\{lawyer\.name\}\}/g, '').replace(/^ *\{\{lawyer\.name\}\}\n/gm, '');
      clear('lawyer');
    } else {
      // Şablon unvanı kendisi yazıyorsa ('Av.{{lawyer.name}}' / 'Av. {{lawyer.name}}') çift unvan üretilmez
      content = content.replace(/Av\.( ?)\{\{lawyer\.name\}\}/g, (_m: string, sep: string) => formatLawyerTitled(data.lawyers[0].name, sep));
      content = content.replace(/\{\{lawyer\.name\}\}/g, () => data.lawyers[0].name);
      content = content.replace(/\{\{lawyer\.barNumber\}\}/g, () => data.lawyers[0].barNumber);
      content = content.replace(/\{\{lawyer\.barCity\}\}/g, () => data.lawyers[0].barCity);
      content = content.replace(/\{\{lawyer\.address\}\}/g, () => data.lawyers[0].address || '');
      content = content.replace(/\{\{lawyer\.phone\}\}/g, () => data.lawyers[0].phone || '');
      content = content.replace(/\{\{lawyer\.fax\}\}/g, () => data.lawyers[0].fax || '');
      // Banka bilgisi formatı: BANKA ADI ŞUBE İBAN: TR...
      const bankInfo = data.lawyers[0].bankName && data.lawyers[0].iban 
        ? `${data.lawyers[0].bankName} İBAN: ${data.lawyers[0].iban}` 
        : '';
      content = content.replace(/\{\{lawyer\.bankInfo\}\}/g, () => bankInfo);
    }
    if (data.debtors.length > 0) {
      content = content.replace(/\{\{debtor\.name\}\}/g, () => data.debtors[0].name);
      content = content.replace(/\{\{debtor\.number\}\}/g, () => { const { identityNo, taxNo } = data.debtors[0]; return taxNo ? ` (VKN: ${taxNo})` : identityNo ? ` (TCKN: ${identityNo})` : ''; });
      content = content.replace(/\{\{debtor\.identityNo\}\}/g, () => data.debtors[0].identityNo || '');
      content = content.replace(/\{\{debtor\.address\}\}/g, () => fullAddressLine(data.debtors[0]));
    }
    if (data.courtInfo?.basis) {
      const { label, lines } = data.courtInfo.basis;
      content = content
        .replace(/\{\{court\.name\}\}\n( *)\{\{court\.caseNumber\}\} E\., \{\{court\.decisionNumber\}\} K\.\n *Karar Tarihi: \{\{court\.decisionDate\}\}/g, (_match, indent: string) => lines.join(`\n${indent}`))
        .replace('DAYANAK İLAM    :', 'DAYANAK BELGE   :')
        .replace('EK: İlam sureti', () => `EK: ${label} sureti`)
        .replace('tutarındaki ilam alacağının', 'tutarındaki alacağın');
    }
    const court = data.courtInfo;
    if (court) {
      content = content.replace(/\{\{court\.name\}\}/g, () => court.name);
      content = content.replace(/\{\{court\.caseNumber\}\}/g, () => court.caseNumber);
      content = content.replace(/\{\{court\.decisionNumber\}\}/g, () => court.decisionNumber);
      content = content.replace(/\{\{court\.decisionDate\}\}/g, () => this.formatDate(court.decisionDate));
      content = content.replace(/\{\{court\.summary\}\}/g, () => court.summary || '');
    } else {
      // İlam bilgisi yoksa boş bırak
      content = content.replace(/\{\{court\.name\}\}/g, '');
      content = content.replace(/\{\{court\.caseNumber\}\}/g, '');
      content = content.replace(/\{\{court\.decisionNumber\}\}/g, '');
      content = content.replace(/\{\{court\.decisionDate\}\}/g, '');
      content = content.replace(/\{\{court\.summary\}\}/g, '');
    }
    // Kira bilgileri
    const lease = data.leaseInfo;
    if (lease) {
      content = content.replace(/\{\{leaseInfo\.leaseType\}\}/g, () => lease.leaseType || '');
      content = content.replace(/\{\{leaseInfo\.yearlyRent\}\}/g, () => lease.yearlyRent || '');
      content = content.replace(/\{\{leaseInfo\.contractType\}\}/g, () => lease.contractType || '');
      content = content.replace(/\{\{leaseInfo\.propertyAddress\}\}/g, () => lease.propertyAddress || '');
    } else {
      content = content.replace(/^.*\{\{leaseInfo\.[a-zA-Z]+\}\}.*\n/gm, ''); // kira bilgisi yoksa satırları basılmaz
    }
    // Takip yolu
    content = content.replace(/\{\{executionPath\}\}/g, () => this.requestPathLabel(data));
    
    // Çek/Senet (instrument) bilgileri
    const instrument = data.instrumentInfo;
    if (instrument) {
      content = content.replace(/\{\{instrument\.serialNo\}\}/g, () => instrument.serialNo || '');
      content = content.replace(/\{\{instrument\.instrumentNo\}\}/g, () => instrument.instrumentNo || '');
      content = content.replace(/\{\{instrument\.issueDate\}\}/g, () => this.formatDate(instrument.issueDate || ''));
      content = content.replace(/\{\{instrument\.dueDate\}\}/g, () => this.formatDate(instrument.dueDate || ''));
      content = content.replace(/\{\{instrument\.presentationDate\}\}/g, () => this.formatDate(instrument.presentationDate || ''));
      content = content.replace(/\{\{instrument\.bounceDate\}\}/g, () => this.formatDate(instrument.bounceDate || ''));
      content = content.replace(/\{\{instrument\.bankName\}\}/g, () => instrument.bankName || '');
      content = content.replace(/\{\{instrument\.branchName\}\}/g, () => instrument.branchName || '');
      content = content.replace(/\{\{instrument\.amount\}\}/g, () => instrument.amount || '');
      content = content.replace(/\{\{instrument\.currency\}\}/g, () => instrument.currency || 'TRY');
      content = content.replace(/\{\{instrument\.amountText\}\}/g, () => instrument.amountText || '');
      content = content.replace(/\{\{instrument\.bounceAmount\}\}/g, () => instrument.bounceAmount || instrument.amount || '');
      content = content.replace(/\{\{instrument\.drawerName\}\}/g, () => instrument.drawerName || '');
      // presentationBank = bankName + branchName
      const presentationBank = [instrument.bankName, instrument.branchName].filter(Boolean).join(' ');
      content = content.replace(/\{\{instrument\.presentationBank\}\}/g, () => presentationBank);
    } else {
      // Instrument bilgisi yoksa boş bırak
      content = content.replace(/\{\{instrument\.[a-zA-Z]+\}\}/g, '');
    }
    
    // Avukat isimleri (birden fazla avukat için)
    if (data.lawyers.length > 0) {
      const lawyerNames = data.lawyers.map(l => l.name).join('\n                                                    ');
      content = content.replace(/\{\{lawyerNames\}\}/g, () => lawyerNames);
    } else {
      content = content.replace(/\{\{lawyerNames\}\}/g, '');
    }
    
    return content;
  }

  private processLoops(content: string, data: TemplateData): string {
    const claimItemsRegex = /\{\{#each claimItems\}\}([\s\S]*?)\{\{\/each\}\}/g;
    content = content.replace(claimItemsRegex, (_match, template) => {
      // Senet satırı yalnız senet alacağını (asıl alacak) yazar: işlemiş faiz ya da masraf "senet alacağı" diye basılmaz
      const principals = template.includes('BONO/SENET ALACAĞI') ? data.claimItems.filter((item) => templateTotalsBucket(item.type) === 'principal') : [];
      return (principals.length > 0 ? principals : data.claimItems).map((item, index) => {
        let itemContent = template;
        itemContent = itemContent.replace(/\{\{@index\}\}/g, (index + 1).toString());
        itemContent = itemContent.replace(/\{\{description\}\}/g, () => item.description);
        itemContent = itemContent.replace(/\{\{amount\}\}/g, () => this.formatMoney(item.amount));
        itemContent = itemContent.replace(/\{\{currency\}\}/g, () => this.getCurrencySymbol(item.currency));
        itemContent = itemContent.replace(/\{\{dueDate\}\}/g, () => item.dueDate ? this.formatDate(item.dueDate) : '');
        itemContent = itemContent.replace(/\{\{interestType\}\}/g, () => item.interestType || '');
        itemContent = itemContent.replace(/\{\{interestAmount\}\}/g, () => item.interestAmount ? this.formatMoney(item.interestAmount) : '');
        // Conditional blocks
        if (item.dueDate) {
          itemContent = itemContent.replace(/\{\{#if dueDate\}\}([\s\S]*?)\{\{\/if\}\}/g, '$1');
        } else {
          itemContent = itemContent.replace(/\{\{#if dueDate\}\}[\s\S]*?\{\{\/if\}\}/g, '');
        }
        if (item.interestAmount) {
          itemContent = itemContent.replace(/\{\{#if interestAmount\}\}([\s\S]*?)\{\{\/if\}\}/g, '$1');
        } else {
          itemContent = itemContent.replace(/\{\{#if interestAmount\}\}[\s\S]*?\{\{\/if\}\}/g, '');
        }
        return itemContent;
      }).join('\n');
    });
    
    // Lawyers loop - {{#each lawyers}}
    const lawyersRegex = /\{\{#each lawyers\}\}([\s\S]*?)\{\{\/each\}\}/g;
    content = content.replace(lawyersRegex, (_match, template) => {
      return data.lawyers.map((lawyer, index) => {
        let itemContent = template;
        itemContent = itemContent.replace(/\{\{@index\}\}/g, (index + 1).toString());
        itemContent = itemContent.replace(/Av\.( ?)\{\{name\}\}/g, (_m: string, sep: string) => formatLawyerTitled(lawyer.name, sep));
        itemContent = itemContent.replace(/\{\{name\}\}/g, () => lawyer.name);
        itemContent = itemContent.replace(/\{\{barNumber\}\}/g, () => lawyer.barNumber || '');
        itemContent = itemContent.replace(/\{\{barCity\}\}/g, () => lawyer.barCity || '');
        itemContent = itemContent.replace(/\{\{address\}\}/g, () => lawyer.address || '');
        itemContent = itemContent.replace(/\{\{phone\}\}/g, () => lawyer.phone || '');
        return itemContent;
      }).join('\n');
    });
    
    const debtorsRegex = /\{\{#each debtors\}\}([\s\S]*?)\{\{\/each\}\}/g;
    content = content.replace(debtorsRegex, (_match, template) => {
      return data.debtors.map((debtor, index) => {
        let itemContent = template;
        itemContent = itemContent.replace(/\{\{@index\}\}/g, (index + 1).toString());
        itemContent = itemContent.replace(/\{\{name\}\}/g, () => debtor.name);
        itemContent = itemContent.replace(/\{\{identityNo\}\}/g, () => debtor.identityNo || '');
        itemContent = itemContent.replace(/\{\{taxNo\}\}/g, () => debtor.taxNo || '');
        itemContent = itemContent.replace(/\{\{identityOrTaxNo\}\}/g, () => debtor.identityNo || debtor.taxNo || '');
        itemContent = itemContent.replace(/\{\{address\}\}/g, () => fullAddressLine(debtor));
        itemContent = itemContent.replace(/\{\{role\}\}/g, () => debtor.role || 'Borçlu');
        // Conditional blocks
        if (debtor.identityNo) {
          itemContent = itemContent.replace(/\{\{#if identityNo\}\}([\s\S]*?)\{\{\/if\}\}/g, '$1');
        } else {
          itemContent = itemContent.replace(/\{\{#if identityNo\}\}[\s\S]*?\{\{\/if\}\}/g, '');
        }
        if (debtor.taxNo) {
          itemContent = itemContent.replace(/\{\{#if taxNo\}\}([\s\S]*?)\{\{\/if\}\}/g, '$1');
        } else {
          itemContent = itemContent.replace(/\{\{#if taxNo\}\}[\s\S]*?\{\{\/if\}\}/g, '');
        }
        itemContent = itemContent.replace(/\{\{#if identityOrTaxNo\}\}([\s\S]*?)\{\{\/if\}\}/g, debtor.identityNo || debtor.taxNo ? '$1' : '');
        // Kimliği olmayan borçluda yalnız boşluktan oluşan satır bırakılmaz
        itemContent = itemContent
          .split('\n')
          .filter((line: string, idx: number, all: string[]) => idx === 0 || idx === all.length - 1 || line.trim().length > 0)
          .map((line: string) => line.trimEnd())
          .join('\n');
        return itemContent;
      }).join('\n');
    });
    // Global conditional blocks
    if (data.creditors.length > 0 && data.creditors[0].identityNo) {
      content = content.replace(/\{\{#if creditor\.identityNo\}\}([\s\S]*?)\{\{\/if\}\}/g, '$1');
    } else {
      content = content.replace(/\{\{#if creditor\.identityNo\}\}[\s\S]*?\{\{\/if\}\}/g, '');
    }
    // İlam özeti zorunlu değildir: yoksa satır basılmaz (önceden ham koşul metni belgede kalıyordu)
    content = data.courtInfo?.summary
      ? content.replace(/\{\{#if court\.summary\}\}([\s\S]*?)\{\{\/if\}\}/g, '$1')
      : content.replace(/\{\{#if court\.summary\}\}[\s\S]*?\{\{\/if\}\}\n?/g, '');
    // creditor.taxNo kontrolü
    if (data.creditors.length > 0 && data.creditors[0].taxNo) {
      content = content.replace(/\{\{#if creditor\.taxNo\}\}([\s\S]*?)\{\{\/if\}\}/g, '$1');
    } else {
      content = content.replace(/\{\{#if creditor\.taxNo\}\}[\s\S]*?\{\{\/if\}\}/g, '');
    }
    // bankInfo kontrolü - bankName ve iban varsa. Vekil koşulunun İÇİNDE durur: önce iç koşul çözülür, yoksa dıştaki ilk kapanışta kesilir
    const hasBankInfo = data.lawyers.length > 0 && data.lawyers[0].bankName && data.lawyers[0].iban;
    if (hasBankInfo) {
      content = content.replace(/\{\{#if lawyer\.bankInfo\}\}([\s\S]*?)\{\{\/if\}\}/g, '$1');
    } else {
      content = content.replace(/\{\{#if lawyer\.bankInfo\}\}[\s\S]*?\{\{\/if\}\}/g, '');
    }
    if (data.lawyers.length > 0 && data.lawyers[0].name) {
      content = content.replace(/\{\{#if lawyer\.name\}\}([\s\S]*?)\{\{\/if\}\}/g, '$1');
    } else {
      content = content.replace(/\{\{#if lawyer\.name\}\}[\s\S]*?\{\{\/if\}\}/g, '');
    }
    return content;
  }

  /**
   * K3-L Faz 2 (owner kararı 2026-09-30): şablon = AÇIKÇA SEÇİLMİŞ takip yolu + belge türü. Dosya kaydında seçim
   * getCaseData()'da çözülür (proceedingSelection); istemci verisinde yalnız açık etiketler çözülür. Dosya türü /
   * enstrüman / kalem türü tek başına kambiyo SEÇTİRMEZ; açık seçim yoksa ilamsız + explicit=false (uyarı loglanır).
   */
  private resolveSelection(
    data: Pick<TemplateData, 'caseType' | 'subCategory' | 'proceedingKind' | 'proceedingSelection'>,
  ): ProceedingSelection {
    const selection =
      data.proceedingSelection ??
      (data.proceedingKind
        ? { kind: data.proceedingKind, basis: 'CLIENT_LABEL' as const, explicit: true, warnings: [] }
        : resolveProceedingSelectionFromLabels(data.caseType, data.subCategory));
    if (!selection.explicit || selection.warnings.length > 0) {
      this.logger.warn(
        `[TemplateSelection] kind=${selection.kind} basis=${selection.basis} explicit=${selection.explicit} warnings=${selection.warnings.join(',')}`,
      );
    }
    return selection;
  }

  private selectionFields(selection: ProceedingSelection): { proceedingKind: ProceedingKind; proceedingSelection: ProceedingSelection } {
    return { proceedingKind: selection.kind, proceedingSelection: selection };
  }

  private getTemplateCode(selection: ProceedingSelection): string {
    const code = TAKIP_TALEBI_TEMPLATE_BY_KIND[selection.kind];
    if (!code) {
      // Takip yolu açıkça kambiyo ama belge türü (çek/senet) belirlenemedi → şablon TAHMİN EDİLMEZ
      throw documentKindUnclearError(selection.warnings);
    }
    return code;
  }

  private formatDate(dateStr: string): string {
    if (!dateStr) return '';
    const date = new Date(dateStr);
    return date.toLocaleDateString('tr-TR', { timeZone: 'Europe/Istanbul', day: '2-digit', month: '2-digit', year: 'numeric' });
  }

  private formatMoney(amount: number): string {
    return amount.toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  private getCurrencySymbol(currency: string): string {
    const symbols: Record<string, string> = { TRY: 'TL', USD: '$', EUR: 'EUR', GBP: 'GBP' };
    return symbols[currency] || currency;
  }

  private generateDefaultTakipTalebi(data: TemplateData): GeneratedDocument {
    return { title: 'TAKİP TALEBİ (ÖRNEK 1)', content: this.renderTemplate(this.getIlamsizTemplate(), data), format: 'text', templateCode: 'ORNEK_1_DEFAULT' };
  }

  // ============================================
  // TAKIP TALEBI SABLONLARI (ORNEK 1)
  // ============================================

  private getIlamsizTemplate(): any {
    return { code: 'ORNEK_1_ILAMSIZ', name: 'Ilamsiz Takip Talebi', content: `                                                                    Örnek No:1

                              TAKİP TALEBİ

1-Alacaklının ve varsa kanuni temsilcisinin vekilinin adı, soyadı, vergi kimlik numarası, T.C. kimlik numarası, alacaklı veya vekili adına ödemenin yapılacağı banka adıyla hesap bilgileri ve yerleşim yerindeki adresi, alacaklı yabancı ülkede oturuyorsa Türkiye'de göstereceği yerleşim yerindeki adresi:

{{creditor.name}}{{#if creditor.identityNo}} (T.C.Kimlik No:{{creditor.identityNo}}){{/if}}{{#if creditor.taxNo}} (Vergi No:{{creditor.taxNo}}){{/if}}
{{creditor.address}}

{{#if lawyer.name}}Av.{{lawyer.name}}
{{lawyer.address}}
Telefon:{{lawyer.phone}} - Faks:{{lawyer.fax}}
{{#if lawyer.bankInfo}}Banka Hesabı:{{lawyer.bankInfo}}{{/if}}{{/if}}

2-Borçlunun ve varsa kanuni temsilcisinin adı, soyadı ve yerleşim yerindeki adresi, alacaklı tarafından biliniyorsa vergi kimlik numarası:

{{#each debtors}}
{{name}}{{#if identityNo}} (TC Kimlik No:{{identityNo}}){{/if}}{{#if taxNo}} (Vergi No:{{taxNo}}){{/if}}
{{address}}
{{/each}}

3-Takip terekeye karşı açılmışsa mirasçıların, adı, soyadı ve yerleşim yerindeki adresleri:

4-Alacağın veya istenen teminatın Türk parasıyla tutarı ve faizli alacaklarda faizin miktarı ile işlemeye başladığı gün; alacak veya teminat yabancı para ise alacağın hangi tarihteki kur üzerinden talep edildiği ve faizi:

{{#each claimItems}}
{{amount}} {{currency}} {{description}}{{#if dueDate}} ({{dueDate}}){{/if}}
{{#if interestAmount}}{{interestAmount}} {{currency}} İşlemiş Faiz ({{interestType}}){{/if}}
{{/each}}
+--------------
{{totals.total}} {{totals.currency}}

{{totals.total}} {{totals.currency}} tutarındaki alacağın icra gideri, vek.ücr.{{interestInfo.clause}} ile tahsili talebidir.{{interestInfo.statement}} (Fazlaya dair ve faiz oranlarındaki artıştan doğan talep hakkımız saklıdır) TBK. 100.mad. gereğince kısmi ödemeler öncelikle işlemiş faiz, masraf ve fer'ilere mahsup edilecektir.

5-Taşınır rehni veya ipotekle temin edilmiş olan bir alacak talebinde rehnedilenin ne olduğu rehnedilen üçüncü şahıslar tarafından verilmiş veya mülkiyeti üçüncü şahsa geçmiş ise adı ve soyadı, rehnedilen şey üzerinde, sonra gelen rehin hakkı varsa bu hakka sahip olan kişinin adı, soyadı, yerleşim yerindeki adresi:

6-Takip, ilâma veya ilâm hükmündeki belgeye müstenit ise ilâm veya belgeyi veren makamın adı, ilâm veya belgenin tarihi, numarası ve özeti:

7-Adî veya hasılat kiralarına ait takip talebi:

8-Tevdi edilen senet (Poliçe, emre muharrer senet, çek) in tarih ve numarası, özeti, senede dayalı değilse borcun sebebi:

{{#each claimItems}}
{{amount}} {{currency}} {{description}}{{#if dueDate}} (Tarih:{{dueDate}}){{/if}}
{{/each}}

9-Alacaklının takip yollarından hangisini seçtiği:

{{executionPath}}

Yukarıda yazdığım hakkımın alınmasını talep ederim.
(İİK m.8, 58)

{{filingDate}}

                                          {{lawyer.name}}
                                          Alacaklı veya Vekilinin İmzası
` };
  }

  private getKambiyoCekTemplate(): any {
    return { code: 'ORNEK_1_KAMBIYO_CEK', name: 'Kambiyo (Cek) Takip Talebi', content: `                                                                    Örnek No:1

                              TAKİP TALEBİ
                    (Kambiyo Senetlerine Mahsus Haciz Yolu)

1-Alacaklının ve varsa kanuni temsilcisinin vekilinin adı, soyadı, vergi kimlik numarası, T.C. kimlik numarası, alacaklı veya vekili adına ödemenin yapılacağı banka adıyla hesap bilgileri ve yerleşim yerindeki adresi, alacaklı yabancı ülkede oturuyorsa Türkiye'de göstereceği yerleşim yerindeki adresi:

{{creditor.name}}{{#if creditor.identityNo}} (T.C.Kimlik No:{{creditor.identityNo}}){{/if}}{{#if creditor.taxNo}} (Vergi No:{{creditor.taxNo}}){{/if}}
{{creditor.address}}

{{#if lawyer.name}}Av.{{lawyer.name}}
{{lawyer.address}}
Telefon:{{lawyer.phone}} - Faks:{{lawyer.fax}}
{{#if lawyer.bankInfo}}Banka Hesabı:{{lawyer.bankInfo}}{{/if}}{{/if}}

2-Borçlunun ve varsa kanuni temsilcisinin adı, soyadı ve yerleşim yerindeki adresi, alacaklı tarafından biliniyorsa vergi kimlik numarası:

{{#each debtors}}
{{name}} ({{role}}){{#if identityNo}} (TC Kimlik No:{{identityNo}}){{/if}}{{#if taxNo}} (Vergi No:{{taxNo}}){{/if}}
{{address}}
{{/each}}

3-Takip terekeye karşı açılmışsa mirasçıların, adı, soyadı ve yerleşim yerindeki adresleri:

4-Alacağın veya istenen teminatın Türk parasıyla tutarı ve faizli alacaklarda faizin miktarı ile işlemeye başladığı gün; alacak veya teminat yabancı para ise alacağın hangi tarihteki kur üzerinden talep edildiği ve faizi:

{{#each claimItems}}
{{amount}} {{currency}} {{description}}{{#if dueDate}} ({{dueDate}}){{/if}}
{{#if interestAmount}}{{interestAmount}} {{currency}} İşlemiş Faiz ({{interestType}}){{/if}}
{{/each}}
+--------------
{{totals.total}} {{totals.currency}}

{{totals.total}} {{totals.currency}} tutarındaki çek alacağının icra gideri, vek.ücr.{{interestInfo.clause}} ile tahsili talebidir.{{interestInfo.statement}} (Fazlaya dair ve faiz oranlarındaki artıştan doğan talep hakkımız saklıdır) TBK. 100.mad. gereğince kısmi ödemeler öncelikle işlemiş faiz, masraf ve fer'ilere mahsup edilecektir.

5-Taşınır rehni veya ipotekle temin edilmiş olan bir alacak talebinde rehnedilenin ne olduğu rehnedilen üçüncü şahıslar tarafından verilmiş veya mülkiyeti üçüncü şahsa geçmiş ise adı ve soyadı, rehnedilen şey üzerinde, sonra gelen rehin hakkı varsa bu hakka sahip olan kişinin adı, soyadı, yerleşim yerindeki adresi:

6-Takip, ilâma veya ilâm hükmündeki belgeye müstenit ise ilâm veya belgeyi veren makamın adı, ilâm veya belgenin tarihi, numarası ve özeti:

7-Adî veya hasılat kiralarına ait takip talebi:

8-Tevdi edilen senet (Poliçe, emre muharrer senet, çek) in tarih ve numarası, özeti, senede dayalı değilse borcun sebebi:

{{checkLines}}

EK: Çek fotokopisi

9-Alacaklının takip yollarından hangisini seçtiği:

{{executionPath}}

Yukarıda yazdığım hakkımın alınmasını talep ederim.
(İİK m.8, 58, 167 vd.)

{{filingDate}}

                                          {{lawyer.name}}
                                          Alacaklı veya Vekilinin İmzası
` };
  }

  private getKambiyoSenetTemplate(): any {
    return { code: 'ORNEK_1_KAMBIYO_SENET', name: 'Kambiyo (Senet) Takip Talebi', content: `                                                                    Örnek No:1

                              TAKİP TALEBİ
                    (Kambiyo Senetlerine Mahsus Haciz Yolu)

1-Alacaklının ve varsa kanuni temsilcisinin vekilinin adı, soyadı, vergi kimlik numarası, T.C. kimlik numarası, alacaklı veya vekili adına ödemenin yapılacağı banka adıyla hesap bilgileri ve yerleşim yerindeki adresi, alacaklı yabancı ülkede oturuyorsa Türkiye'de göstereceği yerleşim yerindeki adresi:

{{creditor.name}}{{#if creditor.identityNo}} (T.C.Kimlik No:{{creditor.identityNo}}){{/if}}{{#if creditor.taxNo}} (Vergi No:{{creditor.taxNo}}){{/if}}
{{creditor.address}}

{{#if lawyer.name}}Av.{{lawyer.name}}
{{lawyer.address}}
Telefon:{{lawyer.phone}} - Faks:{{lawyer.fax}}
{{#if lawyer.bankInfo}}Banka Hesabı:{{lawyer.bankInfo}}{{/if}}{{/if}}

2-Borçlunun ve varsa kanuni temsilcisinin adı, soyadı ve yerleşim yerindeki adresi, alacaklı tarafından biliniyorsa vergi kimlik numarası:

{{#each debtors}}
{{name}} ({{role}}){{#if identityNo}} (TC Kimlik No:{{identityNo}}){{/if}}{{#if taxNo}} (Vergi No:{{taxNo}}){{/if}}
{{address}}
{{/each}}

3-Takip terekeye karşı açılmışsa mirasçıların, adı, soyadı ve yerleşim yerindeki adresleri:

4-Alacağın veya istenen teminatın Türk parasıyla tutarı ve faizli alacaklarda faizin miktarı ile işlemeye başladığı gün; alacak veya teminat yabancı para ise alacağın hangi tarihteki kur üzerinden talep edildiği ve faizi:

{{#each claimItems}}
{{amount}} {{currency}} {{description}}{{#if dueDate}} (Vade:{{dueDate}}){{/if}}
{{#if interestAmount}}{{interestAmount}} {{currency}} İşlemiş Faiz ({{interestType}}){{/if}}
{{/each}}
+--------------
{{totals.total}} {{totals.currency}}

{{totals.total}} {{totals.currency}} tutarındaki senet alacağının icra gideri, vek.ücr.{{interestInfo.clause}} ile tahsili talebidir.{{interestInfo.statement}} (Fazlaya dair ve faiz oranlarındaki artıştan doğan talep hakkımız saklıdır) TBK. 100.mad. gereğince kısmi ödemeler öncelikle işlemiş faiz, masraf ve fer'ilere mahsup edilecektir.

5-Taşınır rehni veya ipotekle temin edilmiş olan bir alacak talebinde rehnedilenin ne olduğu rehnedilen üçüncü şahıslar tarafından verilmiş veya mülkiyeti üçüncü şahsa geçmiş ise adı ve soyadı, rehnedilen şey üzerinde, sonra gelen rehin hakkı varsa bu hakka sahip olan kişinin adı, soyadı, yerleşim yerindeki adresi:

6-Takip, ilâma veya ilâm hükmündeki belgeye müstenit ise ilâm veya belgeyi veren makamın adı, ilâm veya belgenin tarihi, numarası ve özeti:

7-Adî veya hasılat kiralarına ait takip talebi:

8-Tevdi edilen senet (Poliçe, emre muharrer senet, çek) in tarih ve numarası, özeti, senede dayalı değilse borcun sebebi:

{{checkLines}}

EK: Senet aslı

9-Alacaklının takip yollarından hangisini seçtiği:

{{executionPath}}

Yukarıda yazdığım hakkımın alınmasını talep ederim.
(İİK m.8, 58, 167 vd.)

{{filingDate}}

                                          {{lawyer.name}}
                                          Alacaklı veya Vekilinin İmzası
` };
  }

  private getIlamliTemplate(): any {
    return { code: 'ORNEK_1_ILAMLI', name: 'Ilamli Takip Talebi', content: `                                                                    Örnek No:1

                              TAKİP TALEBİ
                              (İlamlı Takip)

1-Alacaklının ve varsa kanuni temsilcisinin vekilinin adı, soyadı, vergi kimlik numarası, T.C. kimlik numarası, alacaklı veya vekili adına ödemenin yapılacağı banka adıyla hesap bilgileri ve yerleşim yerindeki adresi, alacaklı yabancı ülkede oturuyorsa Türkiye'de göstereceği yerleşim yerindeki adresi:

{{creditor.name}}{{#if creditor.identityNo}} (T.C.Kimlik No:{{creditor.identityNo}}){{/if}}{{#if creditor.taxNo}} (Vergi No:{{creditor.taxNo}}){{/if}}
{{creditor.address}}

{{#if lawyer.name}}Av.{{lawyer.name}}
{{lawyer.address}}
Telefon:{{lawyer.phone}} - Faks:{{lawyer.fax}}
{{#if lawyer.bankInfo}}Banka Hesabı:{{lawyer.bankInfo}}{{/if}}{{/if}}

2-Borçlunun ve varsa kanuni temsilcisinin adı, soyadı ve yerleşim yerindeki adresi, alacaklı tarafından biliniyorsa vergi kimlik numarası:

{{#each debtors}}
{{name}}{{#if identityNo}} (TC Kimlik No:{{identityNo}}){{/if}}{{#if taxNo}} (Vergi No:{{taxNo}}){{/if}}
{{address}}
{{/each}}

3-Takip terekeye karşı açılmışsa mirasçıların, adı, soyadı ve yerleşim yerindeki adresleri:

4-Alacağın veya istenen teminatın Türk parasıyla tutarı ve faizli alacaklarda faizin miktarı ile işlemeye başladığı gün; alacak veya teminat yabancı para ise alacağın hangi tarihteki kur üzerinden talep edildiği ve faizi:

{{#each claimItems}}
{{amount}} {{currency}} {{description}}{{#if dueDate}} ({{dueDate}}){{/if}}
{{#if interestAmount}}{{interestAmount}} {{currency}} İşlemiş Faiz ({{interestType}}){{/if}}
{{/each}}
+--------------
{{totals.total}} {{totals.currency}}

{{totals.total}} {{totals.currency}} tutarındaki ilam alacağının icra gideri, vek.ücr.{{interestInfo.clause}} ile tahsili talebidir.{{interestInfo.statement}} (Fazlaya dair ve faiz oranlarındaki artıştan doğan talep hakkımız saklıdır) TBK. 100.mad. gereğince kısmi ödemeler öncelikle işlemiş faiz, masraf ve fer'ilere mahsup edilecektir.

5-Taşınır rehni veya ipotekle temin edilmiş olan bir alacak talebinde rehnedilenin ne olduğu rehnedilen üçüncü şahıslar tarafından verilmiş veya mülkiyeti üçüncü şahsa geçmiş ise adı ve soyadı, rehnedilen şey üzerinde, sonra gelen rehin hakkı varsa bu hakka sahip olan kişinin adı, soyadı, yerleşim yerindeki adresi:

6-Takip, ilâma veya ilâm hükmündeki belgeye müstenit ise ilâm veya belgeyi veren makamın adı, ilâm veya belgenin tarihi, numarası ve özeti:

{{court.name}}
{{court.caseNumber}} E., {{court.decisionNumber}} K.
Karar Tarihi: {{court.decisionDate}}
{{#if court.summary}}Özet: {{court.summary}}{{/if}}

EK: İlam sureti

7-Adî veya hasılat kiralarına ait takip talebi:

8-Tevdi edilen senet (Poliçe, emre muharrer senet, çek) in tarih ve numarası, özeti, senede dayalı değilse borcun sebebi:

{{#each claimItems}}
{{amount}} {{currency}} {{description}}{{#if dueDate}} (Tarih:{{dueDate}}){{/if}}
{{/each}}

9-Alacaklının takip yollarından hangisini seçtiği:

{{executionPath}}

Yukarıda yazdığım hakkımın alınmasını talep ederim.
(İİK m.8, 32 vd.)

{{filingDate}}

                                          {{lawyer.name}}
                                          Alacaklı veya Vekilinin İmzası
` };
  }

  private getNafakaTemplate(): any {
    return { code: 'ORNEK_1_NAFAKA', name: 'Nafaka Takip Talebi', content: `                                                                    Örnek No:1

                              TAKİP TALEBİ
                           (Nafaka Alacağı Takibi)

1-Alacaklının ve varsa kanuni temsilcisinin vekilinin adı, soyadı, vergi kimlik numarası, T.C. kimlik numarası, alacaklı veya vekili adına ödemenin yapılacağı banka adıyla hesap bilgileri ve yerleşim yerindeki adresi, alacaklı yabancı ülkede oturuyorsa Türkiye'de göstereceği yerleşim yerindeki adresi:

{{creditor.name}}{{#if creditor.identityNo}} (T.C.Kimlik No:{{creditor.identityNo}}){{/if}}{{#if creditor.taxNo}} (Vergi No:{{creditor.taxNo}}){{/if}}
{{creditor.address}}

{{#if lawyer.name}}Av.{{lawyer.name}}
{{lawyer.address}}
Telefon:{{lawyer.phone}} - Faks:{{lawyer.fax}}
{{#if lawyer.bankInfo}}Banka Hesabı:{{lawyer.bankInfo}}{{/if}}{{/if}}

2-Borçlunun ve varsa kanuni temsilcisinin adı, soyadı ve yerleşim yerindeki adresi, alacaklı tarafından biliniyorsa vergi kimlik numarası:

{{#each debtors}}{{name}}{{#if identityNo}} (TC Kimlik No:{{identityNo}}){{/if}}{{#if taxNo}} (Vergi No:{{taxNo}}){{/if}}
{{address}}
{{/each}}

3-Takip terekeye karşı açılmışsa mirasçıların, adı, soyadı ve yerleşim yerindeki adresleri:

4-Alacağın veya istenen teminatın Türk parasıyla tutarı ve faizli alacaklarda faizin miktarı ile işlemeye başladığı gün; alacak veya teminat yabancı para ise alacağın hangi tarihteki kur üzerinden talep edildiği ve faizi:

{{#each claimItems}}
{{amount}} {{currency}} {{description}}{{#if dueDate}} ({{dueDate}}){{/if}}
{{#if interestAmount}}{{interestAmount}} {{currency}} İşlemiş Faiz ({{interestType}}){{/if}}
{{/each}}
+--------------
{{totals.total}} {{totals.currency}}

{{totals.total}} {{totals.currency}} tutarındaki birikmiş nafaka alacağının icra gideri, vek.ücr.{{interestInfo.clause}} ile tahsili ve devam eden aylık nafaka bedellerinin tahsili talebidir.{{interestInfo.statement}} (Fazlaya dair ve faiz oranlarındaki artıştan doğan talep hakkımız saklıdır)

5-Taşınır rehni veya ipotekle temin edilmiş olan bir alacak talebinde rehnedilenin ne olduğu rehnedilen üçüncü şahıslar tarafından verilmiş veya mülkiyeti üçüncü şahsa geçmiş ise adı ve soyadı, rehnedilen şey üzerinde, sonra gelen rehin hakkı varsa bu hakka sahip olan kişinin adı, soyadı, yerleşim yerindeki adresi:

6-Takip, ilâma veya ilâm hükmündeki belgeye müstenit ise ilâm veya belgeyi veren makamın adı, ilâm veya belgenin tarihi, numarası ve özeti:

{{court.name}}
{{court.caseNumber}} E., {{court.decisionNumber}} K.
Karar Tarihi: {{court.decisionDate}}
{{#if court.summary}}Özet: {{court.summary}}{{/if}}

EK: Nafaka ilamı sureti

7-Adî veya hasılat kiralarına ait takip talebi:

8-Tevdi edilen senet (Poliçe, emre muharrer senet, çek) in tarih ve numarası, özeti, senede dayalı değilse borcun sebebi:

{{#each claimItems}}
{{amount}} {{currency}} {{description}}{{#if dueDate}} (Tarih:{{dueDate}}){{/if}}
{{/each}}

9-Alacaklının takip yollarından hangisini seçtiği:

{{executionPath}}

Yukarıda yazdığım hakkımın alınmasını talep ederim.
(İİK m.8, 32 vd.)

{{filingDate}}

                                          {{lawyer.name}}
                                          Alacaklı veya Vekilinin İmzası
` };
  }

  private getKiraTemplate(): any {
    return { code: 'ORNEK_1_KIRA', name: 'Kira Alacagi Takip Talebi', content: `                                                                    Örnek No:1

                              TAKİP TALEBİ

1-Alacaklının ve varsa kanuni temsilcisinin vekilinin adı, soyadı, vergi kimlik numarası, T.C. kimlik numarası, alacaklı veya vekili adına ödemenin yapılacağı banka adıyla hesap bilgileri ve yerleşim yerindeki adresi, alacaklı yabancı ülkede oturuyorsa Türkiye'de göstereceği yerleşim yerindeki adresi:

{{creditor.name}}{{#if creditor.identityNo}} (T.C.Kimlik No:{{creditor.identityNo}}){{/if}}{{#if creditor.taxNo}} (Vergi No:{{creditor.taxNo}}){{/if}}
{{creditor.address}}

{{#if lawyer.name}}Av.{{lawyer.name}}
{{lawyer.address}}
Telefon:{{lawyer.phone}} - Faks:{{lawyer.fax}}
{{#if lawyer.bankInfo}}Banka Hesabı:{{lawyer.bankInfo}}{{/if}}{{/if}}

2-Borçlunun ve varsa kanuni temsilcisinin adı, soyadı ve yerleşim yerindeki adresi, alacaklı tarafından biliniyorsa vergi kimlik numarası:

{{#each debtors}}
{{name}}{{#if identityNo}} (TC Kimlik No:{{identityNo}}){{/if}}{{#if taxNo}} (Vergi No:{{taxNo}}){{/if}}
{{address}}
{{/each}}

3-Takip terekeye karşı açılmışsa mirasçıların, adı, soyadı ve yerleşim yerindeki adresleri:

4-Alacağın veya istenen teminatın Türk parasıyla tutarı ve faizli alacaklarda faizin miktarı ile işlemeye başladığı gün; alacak veya teminat yabancı para ise alacağın hangi tarihteki kur üzerinden talep edildiği ve faizi:

{{#each claimItems}}
{{amount}} {{currency}} {{description}}{{#if dueDate}} ({{dueDate}}){{/if}}
{{#if interestAmount}}{{interestAmount}} {{currency}} İşlemiş Faiz ({{interestType}}){{/if}}
{{/each}}
+--------------
{{totals.total}} {{totals.currency}}

{{totals.total}} {{totals.currency}} tutarındaki alacağın icra gideri, vek.ücr.{{interestInfo.clause}} ile tahsili talebidir.{{interestInfo.statement}} (Fazlaya dair ve faiz oranlarındaki artıştan doğan talep hakkımız saklıdır) TBK. 100.mad. gereğince kısmi ödemeler öncelikle işlemiş faiz, masraf ve fer'ilere mahsup edilecektir.

5-Taşınır rehni veya ipotekle temin edilmiş olan bir alacak talebinde rehnedilenin ne olduğu rehnedilen üçüncü şahıslar tarafından verilmiş veya mülkiyeti üçüncü şahsa geçmiş ise adı ve soyadı, rehnedilen şey üzerinde, sonra gelen rehin hakkı varsa bu hakka sahip olan kişinin adı, soyadı, yerleşim yerindeki adresi:

6-Takip, ilâma veya ilâm hükmündeki belgeye müstenit ise ilâm veya belgeyi veren makamın adı, ilâm veya belgenin tarihi, numarası ve özeti:

7-Adî veya hasılat kiralarına ait takip talebi:

Kira Türü: {{leaseInfo.leaseType}}
Yıllık Kira Bedeli: {{leaseInfo.yearlyRent}}
Sözleşme Şekli: {{leaseInfo.contractType}}
{{leaseInfo.propertyAddress}} adresindeki taşınmaz

8-Tevdi edilen senet (Poliçe, emre muharrer senet, çek) in tarih ve numarası, özeti, senede dayalı değilse borcun sebebi:

{{#each claimItems}}
{{amount}} {{currency}} {{description}}{{#if dueDate}} (Tarih:{{dueDate}}){{/if}}
{{/each}}

9-Alacaklının takip yollarından hangisini seçtiği:

{{executionPath}}

Yukarıda yazdığım hakkımın alınmasını talep ederim.
(İİK m.8, 58)

{{filingDate}}

                                          {{lawyer.name}}
                                          Alacaklı veya Vekilinin İmzası
` };
  }

  // ============================================
  // ODEME EMRI SABLONLARI (ORNEK 7)
  // ============================================

  private getOdemeEmriIlamsizTemplate(): any {
    return { code: 'ORNEK_7_ILAMSIZ', name: 'Ilamsiz Odeme Emri', content: `
                              ÖDEME EMRİ
                              (ÖRNEK NO: 7)

{{executionOffice.title}}

DOSYA NO        : {{executionNumber}}

ALACAKLI        : {{creditor.name}}
                  Adres: {{creditor.address}}

VEKİLİ          : Av. {{lawyer.name}}

BORÇLU          :
{{#each debtors}}
  {{@index}}. {{name}} ({{role}})
     {{#if identityNo}}T.C. Kimlik No: {{identityNo}}  {{/if}}{{#if taxNo}}Vergi No: {{taxNo}}{{/if}}
     Adres: {{address}}
{{/each}}

ALACAĞIN TUTARI :
{{#each claimItems}}
  {{@index}}. {{description}}: {{amount}} {{currency}}
{{/each}}

TOPLAM          : {{totals.total}} {{totals.currency}}

{{claimDemand}}

ÖDEME HESABI    : {{executionOffice.account}}

                              *****

${paymentOrderNoticeText('ILAMSIZ')}

Tebliğ Tarihi: ....../....../..........

                                          İcra Müdürü
                                          İmza - Mühür
` };
  }

  /** Rehin, ipotek ve iflas yolu: genel ödeme emrinin düzeni, yolun kendi örnek numarası, başlığı ve ihtarı (payment-order-notice); rehinde rehin bilgisi (S45). */
  private getSpecialPaymentOrderTemplate(path: SpecialPaymentOrderPath): any {
    const base = this.getOdemeEmriIlamsizTemplate().content as string;
    const content = base
      .replace(/^ *\(ÖRNEK NO: 7\)$/m, () => `                              (ÖRNEK NO: ${PAYMENT_ORDER_FORM_NUMBERS[path]})\n                    ${SPECIAL_PATH_TITLES[path].toLocaleUpperCase('tr-TR')}`)
      .replace(TOTAL_LINE, (line) => `${line}${PLEDGE_MARK}`)
      .replace(paymentOrderNoticeText('ILAMSIZ'), () => paymentOrderNoticeText(path));
    return { code: `ODEME_EMRI_${path}`, name: `Odeme Emri - ${SPECIAL_PATH_TITLES[path]}`, content };
  }

  private getOdemeEmriKambiyoTemplate(): any {
    return { code: 'ORNEK_7_KAMBIYO', name: 'Kambiyo Odeme Emri', content: `
                              ÖDEME EMRİ
                              (ÖRNEK NO: 10)
                    KAMBİYO SENETLERİNE MAHSUS HACİZ YOLU

{{executionOffice.title}}

DOSYA NO        : {{executionNumber}}

ALACAKLI        : {{creditor.name}}
                  Adres: {{creditor.address}}

VEKİLİ          : Av. {{lawyer.name}}

BORÇLU          :
{{#each debtors}}
  {{@index}}. {{name}} ({{role}})
     {{#if identityOrTaxNo}}T.C./Vergi No: {{identityOrTaxNo}}{{/if}}
     Adres: {{address}}
{{/each}}

ALACAĞIN TUTARI :
{{#each claimItems}}
  {{@index}}. {{description}}: {{amount}} {{currency}}
{{/each}}

TOPLAM          : {{totals.total}} {{totals.currency}}

{{claimDemand}}

ÖDEME HESABI    : {{executionOffice.account}}

                              *****

${paymentOrderNoticeText('KAMBIYO')}

Tebliğ Tarihi: ....../....../..........

                                          İcra Müdürü
                                          İmza - Mühür
` };
  }

  // ============================================
  // İCRA EMRİ SABLONLARI (ORNEK 4-5)
  // ============================================

  private getIcraEmriTemplate(): any {
    return { code: 'ORNEK_4_ILAMLI', name: 'Ilamli Icra Emri', content: `
                              İCRA EMRİ
                              (ÖRNEK NO: 4-5)

{{executionOffice.title}}

DOSYA NO        : {{executionNumber}}

ALACAKLI        : {{creditor.name}}
                  Adres: {{creditor.address}}

VEKİLİ          : Av. {{lawyer.name}}

BORÇLU          :
{{#each debtors}}
  {{@index}}. {{name}} ({{role}})
     {{#if identityNo}}T.C. Kimlik No: {{identityNo}}  {{/if}}{{#if taxNo}}Vergi No: {{taxNo}}{{/if}}
     Adres: {{address}}
{{/each}}

DAYANAK İLAM    : {{court.name}}
                  {{court.caseNumber}} E., {{court.decisionNumber}} K.
                  Karar Tarihi: {{court.decisionDate}}

ALACAĞIN TUTARI :
{{#each claimItems}}
  {{@index}}. {{description}}: {{amount}} {{currency}}
{{/each}}

TOPLAM          : {{totals.total}} {{totals.currency}}

{{claimDemand}}

ÖDEME HESABI    : {{executionOffice.account}}

                              *****

${executionOrderNoticeText('PARA')}

Tebliğ Tarihi: ....../....../..........

                                          İcra Müdürü
                                          İmza - Mühür
` };
  }

  /** Rehnin paraya çevrilmesi yoluyla icra emri: ipotek Örnek 6 (dayanak akit tablosu, ilam satırı yok), ilamlı taşınır rehni Örnek 44 (S45). */
  /// <remarks>
  /// Çağrıldığı yerler:
  ///  - loadTemplates()
  /// </remarks>
  private getPledgeExecutionOrderTemplate(path: 'IPOTEK' | 'TASINIR_REHNI'): any {
    const isMortgage = path === 'IPOTEK';
    const base = this.getIcraEmriTemplate().content as string;
    const content = (isMortgage ? base.replace(/^DAYANAK İLAM[\s\S]*?(?=^ALACAĞIN TUTARI)/m, '') : base)
      .replace(/^ *\(ÖRNEK NO: 4-5\)$/m, () => `                              (ÖRNEK NO: ${isMortgage ? 6 : 44})\n                    ${SPECIAL_PATH_TITLES[path].toLocaleUpperCase('tr-TR')}`)
      .replace(TOTAL_LINE, (line) => `${line}${PLEDGE_MARK}`)
      .replace(executionOrderNoticeText('PARA'), () => pledgeExecutionOrderNoticeText(path));
    return { code: isMortgage ? 'ORNEK_6_IPOTEK' : 'ORNEK_44_TASINIR_REHNI', name: isMortgage ? 'Ipotek Icra Emri' : 'Ilamli Tasinir Rehni Icra Emri', content };
  }

  private getIcraEmriNafakaTemplate(): any {
    return { code: 'ORNEK_5_NAFAKA', name: 'Nafaka Icra Emri', content: `
                              İCRA EMRİ
                              (ÖRNEK NO: 4-5)
                         NAFAKA ALACAĞI

{{executionOffice.title}}

DOSYA NO        : {{executionNumber}}

ALACAKLI        : {{creditor.name}}
                  Adres: {{creditor.address}}

VEKİLİ          : Av. {{lawyer.name}}

BORÇLU          :
{{#each debtors}}
  {{@index}}. {{name}} ({{role}})
     {{#if identityNo}}T.C. Kimlik No: {{identityNo}}  {{/if}}{{#if taxNo}}Vergi No: {{taxNo}}{{/if}}
     Adres: {{address}}
{{/each}}

DAYANAK İLAM    : {{court.name}}
                  {{court.caseNumber}} E., {{court.decisionNumber}} K. sayılı nafaka ilamı
                  Karar Tarihi: {{court.decisionDate}}

NAFAKA ALACAĞI  :
{{#each claimItems}}
  {{@index}}. {{description}}: {{amount}} {{currency}}
{{/each}}

TOPLAM          : {{totals.total}} {{totals.currency}}

{{claimDemand}}

ÖDEME HESABI    : {{executionOffice.account}}

                              *****

${executionOrderNoticeText('NAFAKA')}

Tebliğ Tarihi: ....../....../..........

                                          İcra Müdürü
                                          İmza - Mühür
` };
  }

  // ============================================
  // HACİZ TUTANAĞI
  // ============================================

  private getHacizTutanagiTemplate(): any {
    return { code: 'HACIZ_TUTANAGI', name: 'Haciz Tutanagi', content: `
                              HACİZ TUTANAĞI

{{executionOffice.title}}

DOSYA NO        : {{executionNumber}}
HACİZ TARİHİ    : {{filingDate}}
HACİZ SAATİ     : .....:......

ALACAKLI        : {{creditor.name}}
VEKİLİ          : Av. {{lawyer.name}}

BORÇLU          :
{{#each debtors}}
  {{@index}}. {{name}} ({{role}})
     Adres: {{address}}
{{/each}}

HACİZ MAHALLİ   : ................................................

                              *****

Yukarıda kimlik ve adresi yazılı borçlunun borcundan dolayı haciz mahallinde aşağıda yazılı malları haczedilmiştir:

HACZEDİLEN MALLAR:

  Sıra  Mal Cinsi ve Özellikleri                    Takdir Edilen Değer
  ----  ------------------------------------------  --------------------
  1.    ............................................  ................. TL
  2.    ............................................  ................. TL
  3.    ............................................  ................. TL

TOPLAM DEĞER    : ................. TL

                              *****

Haczedilen mallar yediemin olarak aşağıda imzası bulunan kişiye teslim edilmiştir.

YEDİEMİN        : ................................................
                  T.C. Kimlik No: ................................
                  Adres: ..........................................

Yediemin, haczedilen malları koruyacağını, muhafaza edeceğini ve istendiğinde teslim edeceğini kabul ve taahhüt etmiştir.

İşbu tutanak mahallinde tanzim edilmiş ve ilgililere okunarak imza altına alınmıştır.

Haciz Memuru: ......................    Alacaklı Vekili: ......................

Borçlu: ............................    Yediemin: ..............................

                                          İcra Müdürü
                                          İmza - Mühür
` };
  }

  // ============================================
  // PDF, WORD VE UDF EXPORT FONKSİYONLARI
  // ============================================

  /**
   * Takip Talebi'ni PDF olarak oluştur
   */
  async generateTakipTalebiPdf(data: TemplateData): Promise<Buffer> {
    // K3-L Faz 2: istemci verisi → normalize (tip takma adları, unvan, toplamlar sunucuda) + TASLAK işareti
    return this.generateTakipTalebiPdfFormatted(this.asDraft(data));
  }

  /**
   * İstemci önizleme verisi → TASLAK belge verisi. Çek tazminatı istemciden ALINMAZ; girdi verildiyse sunucuda
   * (previewCekFormation: kuruş kesinliği, yalnız karşılıksız çekler, yalnız keşideci + keşideci lehine aval) hesaplanır.
   * Önizleme girdisi belge verisine TAŞINMAZ. Yazma yok, onay yok; kesin kalemin yerine geçmez.
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * ///  - TemplateEngineService.resolveDraftInterest() (bütün taslak uçları), asDraft()
   * /// </remarks>
   */
  private normalizeClientDraft(data: TemplateData): TemplateData {
    const { cekFormationPreview, ...rest } = data;
    const draft = normalizeClientTemplateData(rest, this.resolveServerDraftPenalty(cekFormationPreview));
    for (const item of draft.claimItems) assertDescribedPeriodMatches(item.description, item.type, item, data.filingDate);
    return { ...draft, claimItems: draft.claimItems.map((item) => withRecordedInterestPeriod(item, data.filingDate)) };
  }

  /**
   * `resolveDraftInterest` sonucu yeniden normalize EDİLMEZ: sunucunun eklediği tazminat satırı istemci satırı sanılıp atılırdı.
   * `isDraft` istemciden gelemez (DTO kabul etmez).
   */
  private asDraft(data: TemplateData): TemplateData {
    return withPrintableText(data.isDraft ? data : this.normalizeClientDraft(data));
  }

  private resolveServerDraftPenalty(input?: CekFormationPreviewInput): ServerDraftPenalty | null {
    if (!input) return null;
    const preview = previewCekFormation({ instruments: input.instruments ?? [], debtors: input.debtors ?? [] });
    if (preview.durum === 'HESAPLANDI' && preview.tazminat) {
      return {
        status: 'HESAPLANDI',
        amount: preview.tazminat.tutar,
        currency: preview.tazminat.paraBirimi,
        previewHash: preview.previewHash,
      };
    }
    return { status: 'VERI_EKSIK', reason: preview.aciklama, previewHash: preview.previewHash };
  }

  /**
   * Takip Talebi'ni Word (DOCX) olarak oluştur
   */
  async generateTakipTalebiWord(data: TemplateData): Promise<Buffer> {
    // K3-L Faz 2: istemci verisi → normalize (tip takma adları, unvan, toplamlar sunucuda) + TASLAK işareti
    const word = await this.generateTakipTalebiWordFormatted(this.asDraft(data));
    return data.previewTexts ? withWordWatermark(word) : word;
  }

  /**
   * Takip Talebi'ni UDF (UYAP Document Format) olarak oluştur
   */
  generateTakipTalebiUdf(data: TemplateData): UdfDocument {
    return this.createUdfDocument(this.asDraft(data), 'TAKIP_TALEBI', 'ORNEK_1');
  }

  /**
   * Case ID'den PDF oluştur
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TemplateEngineController.downloadPdfFromCase() → GET /template-engine/case/:caseId/pdf (case PDF indirme)
  /// </remarks>
  async generatePdfFromCase(
    caseId: string,
    documentType: 'takip-talebi' | 'odeme-emri' | 'icra-emri',
    tenantId?: string,
    actorUserId?: string,
  ): Promise<Buffer> {
    const caseData = await this.getCaseDataForOfficialTotals(caseId, tenantId, this.knownDocumentType(documentType), 'PDF', this.identityAccess(documentType, 'PDF', actorUserId), actorUserId);
    return this.renderCasePdf(caseData, documentType);
  }

  /**
   * Onay bekleyen metnin filigranlı ön izlemesi. Metin onayı dışındaki bütün kapılar geçerlidir; belge kaydı, hesap kaydı ve kimlik
   * erişimi oluşmaz (alacaklının numarası maskeli yazılır). UYAP biçimi yoktur.
   */
  /// <remarks>Çağrıldığı yerler: DocumentTextController.preview() → GET /template-engine/case/:caseId/onay-taslagi.</remarks>
  async generateApprovalPreview(caseId: string, documentType: CaseDocumentType, format: 'pdf' | 'docx', tenantId: string, actorUserId?: string): Promise<Buffer> {
    const data = await this.getCaseData(caseId, tenantId, undefined, { type: documentType, format: format === 'pdf' ? 'PDF' : 'DOCX', actorUserId, preview: true });
    return format === 'pdf' ? this.renderCasePdf(data, documentType) : withWordWatermark(await this.renderCaseWord(data, documentType));
  }

  private async renderCasePdf(
    caseData: TemplateData,
    documentType: 'takip-talebi' | 'odeme-emri' | 'icra-emri',
  ): Promise<Buffer> {
    // Takip talebi için resmi formatlı PDF kullan
    if (documentType === 'takip-talebi') {
      return this.generateTakipTalebiPdfFormatted(caseData);
    }
    
    // Diğer belge türleri için text-based PDF
    let doc: GeneratedDocument;
    switch (documentType) {
      case 'odeme-emri':
        doc = this.generateOdemeEmri(caseData);
        break;
      case 'icra-emri':
        doc = this.generateIcraEmri(caseData);
        break;
      default:
        doc = this.generateTakipTalebi(caseData);
    }
    
    return this.textToPdf(doc.content, doc.title, Boolean(caseData.previewTexts));
  }

  /**
   * Case ID'den Word oluştur
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TemplateEngineController.downloadWordFromCase() → GET /template-engine/case/:caseId/word (case Word indirme)
  /// </remarks>
  async generateWordFromCase(
    caseId: string,
    documentType: 'takip-talebi' | 'odeme-emri' | 'icra-emri',
    tenantId?: string,
    actorUserId?: string,
  ): Promise<Buffer> {
    const caseData = await this.getCaseDataForOfficialTotals(caseId, tenantId, this.knownDocumentType(documentType), 'DOCX', this.identityAccess(documentType, 'DOCX', actorUserId), actorUserId);
    return this.renderCaseWord(caseData, documentType);
  }

  private async renderCaseWord(
    caseData: TemplateData,
    documentType: 'takip-talebi' | 'odeme-emri' | 'icra-emri',
  ): Promise<Buffer> {
    // Takip talebi için resmi formatlı Word kullan
    if (documentType === 'takip-talebi') {
      return this.generateTakipTalebiWordFormatted(caseData);
    }
    
    // Diğer belge türleri için text-based Word
    let doc: GeneratedDocument;
    switch (documentType) {
      case 'odeme-emri':
        doc = this.generateOdemeEmri(caseData);
        break;
      case 'icra-emri':
        doc = this.generateIcraEmri(caseData);
        break;
      default:
        doc = this.generateTakipTalebi(caseData);
    }
    
    return this.textToWord(doc.content, doc.title, Boolean(caseData.previewTexts));
  }

  /**
   * Case ID'den UDF oluştur (UYAP için)
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TemplateEngineController.generateUdfFromCase() → GET /template-engine/case/:caseId/udf (case UDF üretimi)
  /// </remarks>
  async generateUdfFromCase(
    caseId: string,
    documentType: 'takip-talebi' | 'odeme-emri' | 'icra-emri',
    tenantId?: string,
    actorUserId?: string,
  ): Promise<UdfDocument> {
    const caseData = await this.getCaseDataForOfficialTotals(caseId, tenantId, this.knownDocumentType(documentType), 'UDF', this.identityAccess(documentType, 'UDF', actorUserId), actorUserId);
    
    const documentCodeMap: Record<string, string> = {
      'takip-talebi': 'ORNEK_1',
      'odeme-emri': 'ORNEK_7',
      'icra-emri': 'ORNEK_4',
    };
    
    const documentTypeMap: Record<string, string> = {
      'takip-talebi': 'TAKIP_TALEBI',
      'odeme-emri': 'ODEME_EMRI',
      'icra-emri': 'ICRA_EMRI',
    };
    
    return this.createUdfDocument(
      caseData, 
      documentTypeMap[documentType] || 'TAKIP_TALEBI',
      documentCodeMap[documentType] || 'ORNEK_1'
    );
  }

  /**
   * `.udf` dosyası verilmez: `generateUdfFromCase` UDF dosyası değil, belgenin alanlarını taşıyan veridir; UYAP editörü açamaz (soru 10-B:
   * UYAP'a yüklenebilir dosya üretilmez). Önce belgenin kendi engeli söylenir; belge verilmediğinden kimlik izi ve hesap kaydı yazılmaz.
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TemplateEngineController.downloadUdfFromCase() → GET /template-engine/case/:caseId/udf/download (her zaman nedenle durur)
  /// </remarks>
  async refuseUdfFile(caseId: string, documentType: string, tenantId?: string, actorUserId?: string): Promise<never> {
    await this.getCaseDataForOfficialTotals(caseId, tenantId, this.knownDocumentType(documentType), 'UDF', undefined, actorUserId, true);
    throw uyapFileNotAvailableError();
  }

  // ============================================
  // XML EXPORT METODLARI
  // ============================================

  /**
   * Takip Talebi'ni XML formatında oluştur
   */
  generateTakipTalebiXml(data: TemplateData): string {
    return this.createXmlDocument(this.asDraft(data), 'TAKIP_TALEBI', 'ORNEK_1');
  }

  /**
   * Case ID'den XML oluştur
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TemplateEngineController.downloadXmlFromCase() → GET /template-engine/case/:caseId/xml (case XML indirme)
  /// </remarks>
  async generateXmlFromCase(
    caseId: string,
    documentType: 'takip-talebi' | 'odeme-emri' | 'icra-emri',
    tenantId?: string,
    actorUserId?: string,
  ): Promise<string> {
    const caseData = await this.getCaseDataForOfficialTotals(caseId, tenantId, this.knownDocumentType(documentType), 'XML', this.identityAccess(documentType, 'XML', actorUserId), actorUserId);
    return this.renderCaseXml(caseData, documentType);
  }

  private renderCaseXml(
    caseData: TemplateData,
    documentType: 'takip-talebi' | 'odeme-emri' | 'icra-emri',
  ): string {
    const documentCodeMap: Record<string, string> = {
      'takip-talebi': 'ORNEK_1',
      'odeme-emri': 'ORNEK_7',
      'icra-emri': 'ORNEK_4',
    };
    
    const documentTypeMap: Record<string, string> = {
      'takip-talebi': 'TAKIP_TALEBI',
      'odeme-emri': 'ODEME_EMRI',
      'icra-emri': 'ICRA_EMRI',
    };
    
    return this.createXmlDocument(
      caseData, 
      documentTypeMap[documentType] || 'TAKIP_TALEBI',
      documentCodeMap[documentType] || 'ORNEK_1'
    );
  }

  /**
   * XML belgesi oluştur - UYAP uyumlu format
   */
  private createXmlDocument(data: TemplateData, documentType: string, documentCode: string): string {
    const escapeXml = (str: string | undefined | null): string => {
      if (!str) return '';
      return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
    };

    const creditor = data.creditors[0] || { name: '', address: '', identityNo: '', taxNo: '' };
    const lawyer = data.lawyers[0] || { name: '', barNumber: '', barCity: '', address: '' };
    const { claimItems, startDate } = structuredClaimOf(data);

    let xml = `<?xml version="1.0" encoding="UTF-8"?>
<TakipTalebi version="1.0" documentType="${documentType}" documentCode="${documentCode}">
  <Metadata>
    <FileNumber>${escapeXml(data.fileNumber)}</FileNumber>
    <FilingDate>${escapeXml(data.filingDate)}</FilingDate>
    <CaseType>${escapeXml(data.caseType)}</CaseType>
    <SubCategory>${escapeXml(data.subCategory)}</SubCategory>
    <ExecutionPath>${escapeXml(data.executionPath)}</ExecutionPath>
    <CreatedAt>${new Date().toISOString()}</CreatedAt>
  </Metadata>
  ${data.draftIdentityNotice ? `<!--${xmlCommentText(escapeXml(data.draftIdentityNotice))}-->` : ''}${data.isDraft && data.draftPenaltyNotice ? `<!--${xmlCommentText(escapeXml(data.draftPenaltyNotice))}-->` : ''}
  <ExecutionOffice>
    <Name>${escapeXml(data.executionOffice.name)}</Name>
    <City>${escapeXml(data.executionOffice.city)}</City>
    <UyapCode>${escapeXml(data.executionOffice.uyapCode)}</UyapCode>
  </ExecutionOffice>
  
  <Creditors>`;

    for (const c of data.creditors) {
      xml += `
    <Creditor type="${escapeXml(String(c.type))}">
      <Name>${escapeXml(c.name)}</Name>
      <IdentityNo>${escapeXml(c.identityNo)}</IdentityNo>
      <TaxNo>${escapeXml(c.taxNo)}</TaxNo>
      <Address>${escapeXml(c.address)}</Address>
      <City>${escapeXml(c.city)}</City>
      <District>${escapeXml(c.district)}</District>
    </Creditor>`;
    }

    xml += `
  </Creditors>
  
  <Lawyers>`;

    for (const l of data.lawyers) {
      xml += `
    <Lawyer>
      <Name>${escapeXml(l.name)}</Name>
      <BarNumber>${escapeXml(l.barNumber)}</BarNumber>
      <BarCity>${escapeXml(l.barCity)}</BarCity>
      <Address>${escapeXml(l.address)}</Address>
      <Phone>${escapeXml(l.phone)}</Phone>
      <IBAN>${escapeXml(l.iban)}</IBAN>
    </Lawyer>`;
    }

    xml += `
  </Lawyers>
  
  <Debtors>`;

    for (const d of data.debtors) {
      xml += `
    <Debtor type="${escapeXml(String(d.type))}" role="${escapeXml(d.role)}">
      <Name>${escapeXml(d.name)}</Name>
      <IdentityNo>${escapeXml(d.identityNo)}</IdentityNo>
      <TaxNo>${escapeXml(d.taxNo)}</TaxNo>
      <Address>${escapeXml(d.address)}</Address>
      <City>${escapeXml(d.city)}</City>
      <District>${escapeXml(d.district)}</District>
    </Debtor>`;
    }

    xml += `
  </Debtors>
  
  <ClaimItems>`;

    for (const item of claimItems) {
      xml += `
    <ClaimItem>
      <Type>${escapeXml(item.type)}</Type>
      <Description>${escapeXml(item.description)}</Description>
      <Amount>${escapeXml(String(item.amount))}</Amount>
      <Currency>${escapeXml(item.currency)}</Currency>
      <DueDate>${escapeXml(item.dueDate)}</DueDate>
      <InterestType>${escapeXml(item.interestType)}</InterestType>${item.interestStartDate && data.interestInfo.demanded !== false && !isInterestClaimType(item.type) ? `
      <InterestStartDate>${escapeXml(item.interestStartDate)}</InterestStartDate>` : ''}
    </ClaimItem>`;
    }

    xml += `
  </ClaimItems>
  
  <Totals>
    <Principal>${escapeXml(String(data.totals.principal))}</Principal>
    <Interest>${escapeXml(String(data.totals.interest))}</Interest>
    <Fees>${escapeXml(String(data.totals.fees))}</Fees>
    <Total>${escapeXml(String(data.totals.total))}</Total>
    <Currency>${escapeXml(data.totals.currency)}</Currency>${data.fxClaim ? `
    <FxClaim>
      <ClaimForm>${escapeXml(data.fxClaim.form)}</ClaimForm>
      <RateType>${escapeXml(data.fxClaim.rateType)}</RateType>
      <Rate>${escapeXml(String(data.fxClaim.rate))}</Rate>
      <RateDate>${escapeXml(data.fxClaim.rateDay)}</RateDate>
      <RateSource>${escapeXml(data.fxClaim.rateSource)}</RateSource>
      <TlEquivalent>${data.fxClaim.tlEquivalent.toFixed(2)}</TlEquivalent>
    </FxClaim>` : ''}
  </Totals>`;

    // Faiz istenmiyorsa bölüm yazılmaz; yalnız dövizli dosyanın kayıtlı ödeme talebi varsa o düşmesin diye kalır
    if (data.interestInfo.demanded !== false || data.interestInfo.statement?.trim()) {
      xml += `
  
  <InterestInfo>
    <Type>${escapeXml(data.interestInfo.type)}</Type>
    <Accrual>${escapeXml(data.interestInfo.accrual ?? 'ACCRUES')}</Accrual>${data.interestInfo.rate == null ? '' : `
    <Rate>${escapeXml(String(data.interestInfo.rate))}</Rate>`}${data.interestInfo.rateId ? `
    <RateId>${escapeXml(data.interestInfo.rateId)}</RateId>` : ''}${data.interestInfo.rateDate ? `
    <RateDate>${escapeXml(data.interestInfo.rateDate)}</RateDate>` : ''}
    <Description>${escapeXml(data.interestInfo.description)}</Description>${data.interestInfo.statement?.trim() ? `
    <Statement>${escapeXml(data.interestInfo.statement.trim())}</Statement>` : ''}${data.interestInfo.startsFrom ? `
    <StartsFrom>${escapeXml(data.interestInfo.startsFrom)}</StartsFrom>` : ''}${startDate ? `
    <StartDate>${escapeXml(startDate)}</StartDate>` : ''}${(data.interestInfo.startDates ?? []).map((s, _i, all) => `
    <StartDate${all.some(({ date }) => date !== all[0].date) ? ` amount="${s.amount.toFixed(2)}" currency="${escapeXml(s.currency)}"` : ''}>${escapeXml(s.date)}</StartDate>`).join('')}
    <VariableRate>${escapeXml(String(data.interestInfo.variableRate))}</VariableRate>${(data.interestInfo.components ?? []).map((c) => `
    <Component>
      <Amount>${escapeXml(String(c.amount))}</Amount>
      <Currency>${escapeXml(c.currency)}</Currency>
      <Type>${escapeXml(c.interestTypeCode)}</Type>
      <Rate>${escapeXml(String(c.rate))}</Rate>${c.rateId ? `
      <RateId>${escapeXml(c.rateId)}</RateId>` : ''}
      <VariableRate>${escapeXml(String(c.variableRate))}</VariableRate>
    </Component>`).join('')}
  </InterestInfo>`;
    }

    // Çek/Senet bilgisi varsa ekle
    if (data.instrumentInfo) {
      xml += `
  
  <InstrumentInfo type="${escapeXml(data.instrumentInfo.type)}">
    <SerialNo>${escapeXml(data.instrumentInfo.serialNo)}</SerialNo>
    <InstrumentNo>${escapeXml(data.instrumentInfo.instrumentNo)}</InstrumentNo>
    <IssueDate>${escapeXml(data.instrumentInfo.issueDate)}</IssueDate>
    <DueDate>${escapeXml(data.instrumentInfo.dueDate)}</DueDate>
    <PresentationDate>${escapeXml(data.instrumentInfo.presentationDate)}</PresentationDate>
    <BankName>${escapeXml(data.instrumentInfo.bankName)}</BankName>
    <BranchName>${escapeXml(data.instrumentInfo.branchName)}</BranchName>
    <Amount>${escapeXml(data.instrumentInfo.amount)}</Amount>
    <Currency>${escapeXml(data.instrumentInfo.currency)}</Currency>
    <DrawerName>${escapeXml(data.instrumentInfo.drawerName)}</DrawerName>
  </InstrumentInfo>`;
    }

    // İlam bilgisi varsa ekle
    if (data.courtInfo?.basis) {
      xml += `
  
  <BasisDocument>
    <DocumentType>${escapeXml(data.courtInfo.basis.label)}</DocumentType>
${data.courtInfo.basis.lines.slice(1).map((line) => `    <Detail>${escapeXml(line)}</Detail>`).join('\n')}
    <Summary>${escapeXml(data.courtInfo.summary)}</Summary>
  </BasisDocument>`;
    } else if (data.courtInfo) {
      xml += `
  
  <CourtInfo>
    <CourtName>${escapeXml(data.courtInfo.name)}</CourtName>
    <CaseNumber>${escapeXml(data.courtInfo.caseNumber)}</CaseNumber>
    <DecisionNumber>${escapeXml(data.courtInfo.decisionNumber)}</DecisionNumber>
    <DecisionDate>${escapeXml(data.courtInfo.decisionDate)}</DecisionDate>
    <Summary>${escapeXml(data.courtInfo.summary)}</Summary>
  </CourtInfo>`;
    }

    xml += `
</TakipTalebi>`;

    return xml;
  }

  /** Biçimli takip talebinin 1, 2 ve 4. madde metinleri (alacaklı ile vekil, borçlular, alacak kalemleri); Word ve PDF aynı metni basar. */
  /// <remarks>Çağrıldığı yerler: generateTakipTalebiPdfFormatted(), generateTakipTalebiWordFormatted().</remarks>
  private takipTalebiPartyAndClaimText(data: TemplateData): { creditorText: string; debtorLines: string; claimLines: string } {
    const lawyer = data.lawyers[0];
    let creditorText = creditorBlock(data.creditors);
    if (lawyer?.name) {
      const phone = lawyer.phone ? `Telefon: ${lawyer.phone}` : '';
      const contactLine = lawyer.fax ? `${phone} - Faks: ${lawyer.fax}` : phone && `${phone} - Faks:`;
      const bankLine = lawyer.bankName && lawyer.iban ? `Banka Hesabı: ${lawyer.bankName}${lawyer.branchName ? ` ${lawyer.branchName}${/şubesi?$/iu.test(lawyer.branchName.trim()) ? '' : ' Şubesi'}` : ''} İBAN: ${lawyer.iban}` : '';
      creditorText += `\n\n${[formatLawyerTitled(lawyer.name), lawyer.address, contactLine, bankLine].filter(Boolean).join('\n')}`;
    }

    // F08 EK-4: tüzel kişide ilçe / il satırda bir kez geçer; gerçek kişi satırı değişmez.
    const debtorLines = data.debtors.map((d) => {
      const number = d.taxNo ? formatTaxIdentity(d, 'Vergi No') : d.identityNo ? ` (T.C. Kimlik No: ${d.identityNo})` : '';
      const address = d.taxNo ? formatCreditorAddressLine(d) : [d.address, d.district, d.city].filter(Boolean).join(' / ');
      return `${d.name}${number}${d.address ? `\n${address}` : ''}`;
    }).join('\n\n');

    // Kalemi olmayan veride toplam yazılır
    const line = (amount: number, currency: string, text: string) => `${this.formatMoney(amount)} ${this.getCurrencySymbol(currency)} ${text}`;
    const claimLines = data.claimItems.length > 0
      ? data.claimItems.map((item) => `${line(item.amount, item.currency, item.description)}${item.dueDate ? ` (${this.formatDate(item.dueDate)})` : ''}`)
      : [
          ...(data.totals.principal > 0 ? [line(data.totals.principal, data.totals.currency, 'Asıl Alacak')] : []),
          ...(data.totals.interest > 0 ? [line(data.totals.interest, data.totals.currency, 'İşlemiş Faiz')] : []),
        ];
    return { creditorText, debtorLines, claimLines: claimLines.join('\n') };
  }

  /**
   * Resmi Örnek No:1 formatında Takip Talebi PDF'i oluştur
   */
  private async generateTakipTalebiPdfFormatted(data: TemplateData): Promise<Buffer> {
    // Gömülü Roboto (Türkçe ı İ ş Ş ğ Ğ): standart Courier WinAnsi'dir, bu harfleri bozar — bkz. template-pdf-fonts.ts
    const fonts = getTemplatePdfFonts();

    const PdfPrinterClass = await getPdfPrinter();
    const printer = new PdfPrinterClass(fonts);
    
    // Avukat bilgisi - tam iletişim bilgileri
    const lawyer = data.lawyers[0] || { name: '', address: '', phone: '', fax: '', bankName: '', branchName: '', iban: '', barNumber: '', barCity: '' };
    
    const { creditorText, debtorLines, claimLines } = this.takipTalebiPartyAndClaimText(data);
    
    // Toplam ve faiz açıklaması - düzgün format
    const totalText = [`${this.formatMoney(data.totals.total)} ${this.getCurrencySymbol(data.totals.currency)}`, ...this.fxLines(data)].join('\n');
    const interestDesc = this.claimSentence(data);
    
    // Madde 6 - İlam bilgisi
    const courtText = data.courtInfo?.basis
      ? `${data.courtInfo.basis.lines.join('\n')}${data.courtInfo.summary ? `\nÖzet: ${data.courtInfo.summary}` : ''}`
      : data.courtInfo 
      ? `${data.courtInfo.name}\nEsas No: ${data.courtInfo.caseNumber}\nKarar No: ${data.courtInfo.decisionNumber}\nKarar Tarihi: ${this.formatDate(data.courtInfo.decisionDate)}${data.courtInfo.summary ? `\nÖzet: ${data.courtInfo.summary}` : ''}`
      : '';
    
    // Madde 7 - Kira bilgisi
    const leaseText = data.leaseInfo
      ? `${data.leaseInfo.leaseType ?? ''}\nYıllık Kira: ${data.leaseInfo.yearlyRent ?? ''}\nSözleşme: ${data.leaseInfo.contractType ?? ''}\nAdres: ${data.leaseInfo.propertyAddress}`
      : '';
    
    // Madde 8 - Senet/Çek bilgisi veya borcun sebebi
    let instrumentText = '';
    const formattedInstrumentText = this.formatTakipTalebiInstrumentText(data);
    if (formattedInstrumentText) {
      instrumentText = formattedInstrumentText;
    } else if (data.claimItems.length > 0) {
      // Borcun sebebi olarak alacak kalemlerini yaz
      instrumentText = data.claimItems.map(item => {
        let line = `${this.formatMoney(item.amount)} ${this.getCurrencySymbol(item.currency)} ${item.description}`;
        if (item.dueDate) {
          line += ` (Tarih: ${this.formatDate(item.dueDate)})`;
        }
        return line;
      }).join('\n');
    }
    
    // Takip yolu
    const executionPath = this.requestPathLabel(data);

    // Tablo formatında 9 madde - %25 sol (başlık), %75 sağ (değer)
    const rows = [
      // Madde 1 - Alacaklı
      [
        { text: '1-Alacaklının ve varsa kanuni temsilcisinin ve vekilinin adı, soyadı, vergi kimlik numarası, T.C. kimlik numarası, alacaklı veya vekili adına ödemenin yapılacağı banka adıyla hesap bilgileri ve yerleşim yerindeki adresi:', style: 'label' },
        { text: creditorText || '', style: 'value' }
      ],
      // Madde 2 - Borçlu
      [
        { text: '2-Borçlunun ve varsa kanuni temsilcisinin adı, soyadı ve yerleşim yerindeki adresi:', style: 'label' },
        { text: debtorLines || '', style: 'value' }
      ],
      // Madde 3 - Mirasçılar
      [
        { text: '3-Takip terekeye karşı açılmışsa mirasçıların, adı, soyadı ve yerleşim yerindeki adresleri:', style: 'label' },
        { text: data.estateInfo ? data.estateInfo.heirs.map(h => `${h.name}\n${h.address}`).join('\n\n') : '', style: 'value' }
      ],
      // Madde 4 - Alacak tutarı ve faiz
      [
        { text: '4-Alacağın veya istenen teminatın Türk parasıyla tutarı ve faizli alacaklarda faizin miktarı ile işlemeye başladığı gün:', style: 'label' },
        {
          text: `${claimLines}\n+--------------\n${totalText}\n\n${interestDesc}`,
          style: 'value'
        }
      ],
      // Madde 5 - Rehin/İpotek
      [
        { text: '5-Taşınır rehni veya ipotekle temin edilmiş olan bir alacak talebinde rehnedilenin ne olduğu:', style: 'label' },
        { text: data.collateralInfo?.lines.join('\n') ?? '', style: 'value' }
      ],
      // Madde 6 - İlam bilgisi
      [
        { text: '6-Takip, ilâma veya ilâm hükmündeki belgeye müstenit ise ilâm veya belgeyi veren makamın adı, ilâm veya belgenin tarihi, numarası ve özeti:', style: 'label' },
        { text: courtText, style: 'value' }
      ],
      // Madde 7 - Kira
      [
        { text: '7-Adî veya hasılat kiralarına ait takip talebi:', style: 'label' },
        { text: leaseText, style: 'value' }
      ],
      // Madde 8 - Senet/Çek veya borcun sebebi
      [
        { text: '8-Tevdi edilen senet (Poliçe, emre muharrer senet, çek) in tarih ve numarası, özeti, senede dayalı değilse borcun sebebi:', style: 'label' },
        { text: instrumentText, style: 'value' }
      ],
      // Madde 9 - Takip yolu
      [
        { text: '9-Alacaklının takip yollarından hangisini seçtiği:', style: 'label' },
        { text: executionPath, style: 'valueBold' }
      ],
    ];
    const layout = {
      hLineWidth: () => 0.5,
      vLineWidth: () => 0.5,
      hLineColor: () => '#000000',
      vLineColor: () => '#000000',
      paddingLeft: () => 4,
      paddingRight: () => 4,
      paddingTop: () => 3,
      paddingBottom: () => 3,
    };
    // pdfmake bölünmezliği satıra değil tabloya uygular ve sayfadan uzun bölünmez satırı keser: ardışık kısa satırlar bölünmeyen,
    // uzun satırlar bölünebilen tablolara ayrılır. Tablolar ortak çizgide üst üste biner; görünüm tek tablodur.
    const groups: Array<{ short: boolean; body: typeof rows }> = [];
    for (const row of rows) {
      const short = isShortRow(row[0].text, row[1].text);
      const last = groups[groups.length - 1];
      if (last?.short === short) last.body.push(row);
      else groups.push({ short, body: [row] });
    }
    const tables = groups.map(({ short, body }, index) => ({
      table: { widths: ['25%', '75%'], body, dontBreakRows: short },
      layout,
      margin: [0, index ? -0.5 : 0, 0, 0] as [number, number, number, number],
    }));

    const docDefinition: TDocumentDefinitions = {
      content: [
        // K3-L Faz 2: istemci verisiyle üretilen önizleme TASLAK olarak işaretlenir
        ...(data.isDraft ? [{ text: DRAFT_DOCUMENT_NOTICE, bold: true, color: '#C00000', margin: [0, 0, 0, 6] as [number, number, number, number] }] : []),
        ...(data.isDraft && (data.draftPenaltyNotice || (data.draftExcludedItems?.length ?? 0) > 0)
          ? [{ text: data.draftPenaltyNotice ?? DRAFT_EXCLUDED_PENALTY_NOTICE, color: '#C00000', margin: [0, 0, 0, 6] as [number, number, number, number] }]
          : []),
        ...(data.draftIdentityNotice
          ? [{ text: data.draftIdentityNotice, color: '#C00000', margin: [0, 0, 0, 6] as [number, number, number, number] }]
          : []),
        // Başlık satırı
        {
          columns: [
            { text: 'TAKİP TALEBİ', style: 'header', width: '*', decoration: 'underline' as const },
            { text: 'Örnek No:1', style: 'subheader', width: 'auto', alignment: 'right' as const }
          ],
          margin: [0, 0, 0, 8] as [number, number, number, number]
        },
        ...tables,
        // Talep metni, tarih ve imza sayfa sonunda bölünmez
        {
          unbreakable: true,
          stack: [
            // Alt kısım - talep metni
            {
              text: `Yukarıda yazdığım hakkımın alınmasını talep ederim. ${requestArticles(data)}`,
              style: 'content',
              margin: [0, 8, 0, 3] as [number, number, number, number]
            },
            // Tarih ve İmza
            {
              columns: [
                { text: this.formatDate(data.filingDate), style: 'content', width: 'auto' },
                { text: '', width: '*' },
                { 
                  text: `${lawyer.name || 'Alacaklı'}\nAlacaklı veya Vekilinin İmzası`, 
                  style: 'signature', 
                  alignment: 'right' as const,
                  width: 'auto'
                }
              ],
              margin: [0, 12, 0, 0] as [number, number, number, number]
            }
          ],
        },
      ],
      styles: {
        header: {
          fontSize: 12,
          bold: true,
          font: TEMPLATE_PDF_FONT
        },
        subheader: {
          fontSize: 10,
          font: TEMPLATE_PDF_FONT
        },
        label: {
          fontSize: 8,
          font: TEMPLATE_PDF_FONT
        },
        value: {
          fontSize: 8,
          font: TEMPLATE_PDF_FONT
        },
        valueBold: {
          fontSize: 8,
          font: TEMPLATE_PDF_FONT,
          bold: true
        },
        content: {
          fontSize: 9,
          font: TEMPLATE_PDF_FONT
        },
        signature: {
          fontSize: 9,
          font: TEMPLATE_PDF_FONT
        }
      },
      defaultStyle: {
        font: TEMPLATE_PDF_FONT
      },
      pageSize: 'A4',
      pageMargins: [25, 20, 25, 20] as [number, number, number, number]
    };

    return new Promise((resolve, reject) => {
      try {
        const pdfDoc = printer.createPdfKitDocument(data.previewTexts ? withPdfPreviewMark(docDefinition) : docDefinition);
        const chunks: Buffer[] = [];
        
        pdfDoc.on('data', (chunk: Buffer) => chunks.push(chunk));
        pdfDoc.on('end', () => resolve(Buffer.concat(chunks)));
        pdfDoc.on('error', reject);
        
        pdfDoc.end();
      } catch (error) {
        reject(error);
      }
    });
  }

  /**
   * Text içeriğini PDF'e dönüştür
   */
  private async textToPdf(content: string, title: string, preview = false): Promise<Buffer> {
    // Gömülü Roboto (Türkçe ı İ ş Ş ğ Ğ): standart Courier WinAnsi'dir, bu harfleri bozar — bkz. template-pdf-fonts.ts
    const fonts = getTemplatePdfFonts();

    const PdfPrinterClass = await getPdfPrinter();
    const printer = new PdfPrinterClass(fonts);
    
    // İçeriği temizle ve satırlara böl
    const cleanedContent = content
      .trim() // Baş ve sondaki boşlukları kaldır
      .replace(/\n{3,}/g, '\n\n'); // 3+ ardışık boş satırı 2'ye indir
    
    const lines = cleanedContent.split('\n');
    const docContent: any[] = [];
    
    // Başlık
    docContent.push({
      text: title,
      style: 'header',
      alignment: 'center',
      margin: [0, 0, 0, 20]
    });
    
    // İçerik satırları
    // Şablonlar tek aralıklı yazı tipine göre boşlukla hizalıdır: satır başı boşluk / `ETİKET   : değer` sütunları eski
    // Courier ızgarasındaki aynı konumlara oturtulur (metin değişmez) — bkz. template-pdf-text-grid.ts
    const signature = signatureStart(lines);
    lines.slice(0, signature).forEach(line => {
      docContent.push(buildGridLine(line, 10, 'content'));
    });
    // İmza yeri sayfa sonunda bölünmez, imza son sayfada tek başına kalmaz
    if (signature < lines.length) docContent.push({ stack: lines.slice(signature).map((line) => buildGridLine(line, 10, 'content')), unbreakable: true });

    const docDefinition: TDocumentDefinitions = {
      content: docContent,
      styles: {
        header: {
          fontSize: 14,
          bold: true,
          font: TEMPLATE_PDF_FONT
        },
        content: {
          fontSize: 10,
          font: TEMPLATE_PDF_FONT
        }
      },
      defaultStyle: {
        font: TEMPLATE_PDF_FONT
      },
      pageSize: 'A4',
      pageMargins: [40, 60, 40, 60] as [number, number, number, number]
    };

    return new Promise((resolve, reject) => {
      try {
        const pdfDoc = printer.createPdfKitDocument(preview ? withPdfPreviewMark(docDefinition) : docDefinition);
        const chunks: Buffer[] = [];
        
        pdfDoc.on('data', (chunk: Buffer) => chunks.push(chunk));
        pdfDoc.on('end', () => resolve(Buffer.concat(chunks)));
        pdfDoc.on('error', reject);
        
        pdfDoc.end();
      } catch (error) {
        reject(error);
      }
    });
  }

  /**
   * Resmi Örnek No:1 formatında Takip Talebi Word belgesi oluştur
   */
  private async generateTakipTalebiWordFormatted(data: TemplateData): Promise<Buffer> {
    // Avukat bilgisi - tam iletişim bilgileri
    const lawyer = data.lawyers[0] || { name: '', address: '', phone: '', fax: '', bankName: '', branchName: '', iban: '', barNumber: '', barCity: '' };
    
    const { creditorText, debtorLines, claimLines } = this.takipTalebiPartyAndClaimText(data);
    
    // Dövizli takipte Türk Lirası karşılığı, kur ve talep biçimi toplamın altına yazılır
    const totalText = [`${this.formatMoney(data.totals.total)} ${this.getCurrencySymbol(data.totals.currency)}`, ...this.fxLines(data)].join('\n');
    
    const interestDesc = this.claimSentence(data);
    
    // Madde 6 - İlam bilgisi
    const courtText = data.courtInfo?.basis
      ? `${data.courtInfo.basis.lines.join('\n')}${data.courtInfo.summary ? `\nÖzet: ${data.courtInfo.summary}` : ''}`
      : data.courtInfo 
      ? `${data.courtInfo.name}\nEsas No: ${data.courtInfo.caseNumber}\nKarar No: ${data.courtInfo.decisionNumber}\nKarar Tarihi: ${this.formatDate(data.courtInfo.decisionDate)}${data.courtInfo.summary ? `\nÖzet: ${data.courtInfo.summary}` : ''}`
      : '';
    
    // Madde 7 - Kira bilgisi
    const leaseText = data.leaseInfo
      ? `${data.leaseInfo.leaseType ?? ''}\nYıllık Kira: ${data.leaseInfo.yearlyRent ?? ''}\nSözleşme: ${data.leaseInfo.contractType ?? ''}\nAdres: ${data.leaseInfo.propertyAddress}`
      : '';
    
    // Madde 8 - Senet/Çek bilgisi veya borcun sebebi
    let instrumentText = '';
    const formattedInstrumentText = this.formatTakipTalebiInstrumentText(data);
    if (formattedInstrumentText) {
      instrumentText = formattedInstrumentText;
    } else if (data.claimItems.length > 0) {
      instrumentText = data.claimItems.map(item => {
        let line = `${this.formatMoney(item.amount)} ${this.getCurrencySymbol(item.currency)} ${item.description}`;
        if (item.dueDate) {
          line += ` (Tarih: ${this.formatDate(item.dueDate)})`;
        }
        return line;
      }).join('\n');
    }
    
    // Takip yolu
    const executionPath = this.requestPathLabel(data);

    // Metni satırlara bölerek Paragraph dizisi oluştur
    const textToParagraphs = (text: string, fontSize: number = 16): Paragraph[] => {
      if (!text) return [new Paragraph({ children: [] })];
      const lines = text.split('\n');
      return lines.map(line => new Paragraph({
        children: [new TextRun({ text: line || ' ', size: fontSize, font: 'Courier New' })],
        spacing: { after: 20 }
      }));
    };

    // Tablo satırları oluştur - %25 sol (başlık), %75 sağ (değer) - çok satırlı destek
    const createTableRow = (label: string, value: string): TableRow => {
      return new TableRow({
        cantSplit: isShortRow(label, value),
        children: [
          new TableCell({
            width: { size: 25, type: WidthType.PERCENTAGE },
            children: textToParagraphs(label, 16),
            borders: { top: { style: BorderStyle.SINGLE, size: 1 }, bottom: { style: BorderStyle.SINGLE, size: 1 }, left: { style: BorderStyle.SINGLE, size: 1 }, right: { style: BorderStyle.SINGLE, size: 1 } }
          }),
          new TableCell({
            width: { size: 75, type: WidthType.PERCENTAGE },
            children: textToParagraphs(value, 16),
            borders: { top: { style: BorderStyle.SINGLE, size: 1 }, bottom: { style: BorderStyle.SINGLE, size: 1 }, left: { style: BorderStyle.SINGLE, size: 1 }, right: { style: BorderStyle.SINGLE, size: 1 } }
          })
        ]
      });
    };

    const table = new Table({
      width: { size: 100, type: WidthType.PERCENTAGE },
      rows: [
        createTableRow('1-Alacaklının ve varsa kanuni temsilcisinin ve vekilinin adı, soyadı, vergi kimlik numarası, T.C. kimlik numarası, alacaklı veya vekili adına ödemenin yapılacağı banka adıyla hesap bilgileri ve yerleşim yerindeki adresi:', creditorText),
        createTableRow('2-Borçlunun ve varsa kanuni temsilcisinin adı, soyadı ve yerleşim yerindeki adresi:', debtorLines || ''),
        createTableRow('3-Takip terekeye karşı açılmışsa mirasçıların, adı, soyadı ve yerleşim yerindeki adresleri:', data.estateInfo ? data.estateInfo.heirs.map(h => `${h.name}\n${h.address}`).join('\n\n') : ''),
        createTableRow('4-Alacağın veya istenen teminatın Türk parasıyla tutarı ve faizli alacaklarda faizin miktarı ile işlemeye başladığı gün:', `${claimLines}\n+--------------\n${totalText}\n\n${interestDesc}`),
        createTableRow('5-Taşınır rehni veya ipotekle temin edilmiş olan bir alacak talebinde rehnedilenin ne olduğu:', data.collateralInfo?.lines.join('\n') ?? ''),
        createTableRow('6-Takip, ilâma veya ilâm hükmündeki belgeye müstenit ise ilâm veya belgeyi veren makamın adı, ilâm veya belgenin tarihi, numarası ve özeti:', courtText),
        createTableRow('7-Adî veya hasılat kiralarına ait takip talebi:', leaseText),
        createTableRow('8-Tevdi edilen senet (Poliçe, emre muharrer senet, çek) in tarih ve numarası, özeti, senede dayalı değilse borcun sebebi:', instrumentText),
        createTableRow('9-Alacaklının takip yollarından hangisini seçtiği:', executionPath),
      ]
    });

    const doc = new Document({
      sections: [{
        ...(data.previewTexts ? { headers: previewWordHeader() } : {}),
        properties: {
          page: { margin: { top: 454, right: 567, bottom: 454, left: 567 } } // 0.8cm top/bottom, 1cm left/right
        },
        children: [
          // K3-L Faz 2: istemci verisiyle üretilen önizleme TASLAK olarak işaretlenir
          ...(data.isDraft
            ? [new Paragraph({ children: [new TextRun({ text: DRAFT_DOCUMENT_NOTICE, bold: true, color: 'C00000', size: 18, font: 'Courier New' })] })]
            : []),
          ...(data.isDraft && (data.draftPenaltyNotice || (data.draftExcludedItems?.length ?? 0) > 0)
            ? [new Paragraph({ children: [new TextRun({ text: data.draftPenaltyNotice ?? DRAFT_EXCLUDED_PENALTY_NOTICE, color: 'C00000', size: 16, font: 'Courier New' })] })]
            : []),
          ...(data.draftIdentityNotice
            ? [new Paragraph({ children: [new TextRun({ text: data.draftIdentityNotice, color: 'C00000', size: 16, font: 'Courier New' })] })]
            : []),
          // Başlık satırı
          new Paragraph({
            children: [
              new TextRun({ text: 'TAKİP TALEBİ', bold: true, size: 24, font: 'Courier New' }),
              new TextRun({ text: '                                              Örnek No:1', size: 18, font: 'Courier New' })
            ],
            spacing: { after: 150 }
          }),
          // Tablo
          table,
          // Alt kısım
          new Paragraph({
            children: [new TextRun({ text: `Yukarıda yazdığım hakkımın alınmasını talep ederim. ${requestArticles(data)}`, size: 18, font: 'Courier New' })],
            keepNext: true,
            spacing: { before: 150 }
          }),
          // Tarih
          new Paragraph({
            children: [new TextRun({ text: this.formatDate(data.filingDate), size: 18, font: 'Courier New' })],
            keepNext: true,
            spacing: { before: 100 }
          }),
          // İmza
          new Paragraph({
            children: [new TextRun({ text: lawyer.name || 'Alacaklı', size: 18, font: 'Courier New' }), new TextRun({ text: 'Alacaklı veya Vekilinin İmzası', break: 1, size: 18, font: 'Courier New' })],
            keepLines: true,
            alignment: AlignmentType.RIGHT,
            spacing: { before: 200 }
          })
        ]
      }]
    });

    return Packer.toBuffer(doc);
  }

  /**
   * Text içeriğini Word (DOCX) dosyasına dönüştür
   */
  private async textToWord(content: string, title: string, preview = false): Promise<Buffer> {
    // Önce içeriği temizle - sondaki boşlukları kaldır ve ardışık boş satırları birleştir
    const cleanedContent = printableText(content)
      .trim() // Baş ve sondaki boşlukları kaldır
      .replace(/\n{3,}/g, '\n\n'); // 3+ ardışık boş satırı 2'ye indir
    
    const lines = cleanedContent.split('\n');
    const paragraphs: Paragraph[] = [];
    
    // Başlık
    paragraphs.push(
      new Paragraph({
        children: [
          new TextRun({
            text: printableText(title),
            bold: true,
            size: 28, // 14pt
            font: 'Courier New'
          })
        ],
        alignment: AlignmentType.CENTER,
        heading: HeadingLevel.HEADING_1,
        spacing: { after: 400 }
      })
    );
    
    // İçerik satırları - boş satırları daha küçük spacing ile ekle
    const signature = signatureStart(lines);
    lines.forEach((line, index) => {
      const isEmpty = !line.trim();
      paragraphs.push(
        new Paragraph({
          children: [
            new TextRun({
              text: line || ' ',
              size: 20, // 10pt
              font: 'Courier New'
            })
          ],
          ...(index >= signature ? { keepLines: true, ...(index < lines.length - 1 ? { keepNext: true } : {}) } : {}),
          spacing: { 
            line: 240, // Single line spacing
            after: isEmpty ? 0 : 0 // Boş satırlar için ekstra boşluk yok
          }
        })
      );
    });

    const doc = new Document({
      sections: [{
        ...(preview ? { headers: previewWordHeader() } : {}),
        properties: {
          page: {
            margin: {
              top: 1440, // 1 inch
              right: 1440,
              bottom: 1440,
              left: 1440
            }
          }
        },
        children: paragraphs
      }]
    });

    return Packer.toBuffer(doc);
  }

  /**
   * UDF (UYAP Document Format) belgesi oluştur
   */
  private createUdfDocument(data: TemplateData, documentType: string, documentCode: string): UdfDocument {
    const now = new Date().toISOString();
    const instrumentInfos = this.getInstrumentInfos(data);
    const { claimItems, startDate } = structuredClaimOf(data);
    
    return {
      version: '1.0',
      documentType,
      documentCode,
      createdAt: now,
      metadata: {
        fileNumber: data.fileNumber,
        executionOfficeCode: data.executionOffice.uyapCode,
        caseType: data.caseType,
        subCategory: data.subCategory,
        ...(data.draftIdentityNotice ? { identityNotice: data.draftIdentityNotice } : {}),
        ...(data.isDraft && data.draftPenaltyNotice ? { penaltyNotice: data.draftPenaltyNotice } : {}),
      },
      content: {
        sections: [
          {
            type: 'HEADER',
            title: 'Takip Bilgileri',
            data: {
              fileNumber: data.fileNumber,
              filingDate: data.filingDate,
              executionNumber: data.executionNumber,
              executionOffice: data.executionOffice,
              executionPath: data.executionPath
            }
          },
          {
            type: 'CREDITORS',
            title: 'Alacaklılar',
            data: {
              creditors: data.creditors
            }
          },
          {
            type: 'LAWYERS',
            title: 'Vekiller',
            data: {
              lawyers: data.lawyers
            }
          },
          {
            type: 'DEBTORS',
            title: 'Borçlular',
            data: {
              debtors: data.debtors
            }
          },
          {
            type: 'CLAIMS',
            title: 'Alacak Kalemleri',
            data: {
              claimItems,
              totals: data.totals,
              ...(data.fxClaim ? { fxClaim: data.fxClaim } : {})
            }
          },
          ...(data.interestInfo.demanded === false && !data.interestInfo.statement?.trim() ? [] : [{
            type: 'INTEREST',
            title: 'Faiz Bilgileri',
            data: {
              interestInfo: { ...data.interestInfo, ...(startDate ? { startDate } : {}) }
            }
          }]),
          ...(instrumentInfos.length > 0 ? [{
            type: 'INSTRUMENT_INFO',
            title: 'Kambiyo Senedi Bilgileri',
            data: {
              instrumentInfo: instrumentInfos[0],
              ...(instrumentInfos.length > 1 ? { instrumentInfos } : {}),
            }
          }] : []),
          ...(data.leaseInfo ? [{
            type: 'LEASE_INFO',
            title: 'Kira Bilgileri',
            data: {
              leaseInfo: data.leaseInfo
            }
          }] : []),
          ...(data.courtInfo ? [{
            type: 'COURT_INFO',
            title: data.courtInfo.basis ? 'Dayanak Belge Bilgileri' : 'Mahkeme Bilgileri',
            data: {
              courtInfo: data.courtInfo
            }
          }] : []),
          ...(data.collateralInfo ? [{
            type: 'COLLATERAL_INFO',
            title: 'Rehin/İpotek Bilgileri',
            data: {
              collateralInfo: data.collateralInfo
            }
          }] : [])
        ]
      },
      signature: data.lawyers.length > 0 ? {
        lawyerBarNumber: data.lawyers[0].barNumber,
        lawyerName: data.lawyers[0].name,
        timestamp: now
      } : undefined
    };
  }

  /**
   * Karşılıksız Çek Şikayet Dilekçesi Şablonu
   */
  private getKarsiliksizCekSikayetTemplate(): any {
    return {
      content: `
                              {{executionOffice.city}} İCRA CEZA MAHKEMESİNE

MÜŞTEKİ        : {{creditor.name}} {{#if creditor.identityNo}}(TCKN: {{creditor.identityNo}}){{/if}}{{#if creditor.taxNo}}(VKN: {{creditor.taxNo}}){{/if}}
                 {{creditor.address}}

VEKİLLERİ      : {{#each lawyers}}{{name}}
                 {{address}}
                 {{/each}}

SANIK          : {{debtor.name}}{{debtor.number}}
                 {{debtor.address}}

SUÇ            : 5941 sayılı Kanuna Muhalefet Suçu (Karşılıksız Çek Keşide Etme Suçu)

SUÇ TARİHİ     : {{instrument.presentationDate}}

İBRAZ EDİLDİĞİ YER  : {{instrument.presentationBank}}

KONU           : Sanığın karşılıksız çek keşide etme suçundan cezalandırılması ve 
                 hakkında koruma tedbiri olarak "çek düzenleme ve çek hesabı açma yasağına" 
                 karar verilmesi istemidir.

AÇIKLAMALAR    :

1. Sanık {{debtor.name}}{{debtor.number}}, {{instrument.presentationBank}} nezdindeki "{{instrument.serialNo}}" seri numaralı, {{instrument.issueDate}} keşide tarihli, {{instrument.amount}} {{instrument.currency}} ({{instrument.amountText}}) bedelli çeki keşide etmiştir.

2. Çekin hamili olan müşteki, {{instrument.serialNo}} seri numaralı çeki {{instrument.presentationDate}} tarihinde {{instrument.presentationBank}}'na ibraz etmiş ve çekin karşılıksız olduğu görülmüştür. Çek hakkında {{instrument.bounceDate}} tarihinde karşılıksızdır işlemi yapılmıştır.

3. Bilindiği üzere karşılıksız çek keşide etme suçu, 5941 sayılı Kanun'un 5. Maddesinde düzenlenmiştir. Anılan kanunun maddesinde: "Üzerinde yazılı bulunan düzenleme tarihine göre kanuni ibraz süresi içinde ibrazında, çekle ilgili olarak "karşılıksızdır" işlemi yapılmasına sebebiyet veren kişi hakkında, hamilin şikâyeti üzerine, her bir çekle ilgili olarak binbeşyüz güne kadar adli para cezasına hükmolunur." denilmek suretiyle karşılıksız işlemine sebebiyet verilmesi halinde çeki bulunmasına sebebiyet veren kişi hakkında adli para cezasına hükmolunacağı açık bir şekilde belirtilmiştir. Somut olayda anılan hüküm uyarınca karşılıksız çek keşide etme suçunun tüm unsurlarının oluştuğu sabittir.

4. Anılan kanun maddesi ile korunan hukuki yarar, kamu nezdinde çekin güvenilir bir ödeme aracı olmasını sağlamaktır. Söz konusu suç ise çekin muhatap bankaya ibrazı ve ibrazında çekle ilgili kısmen veya tamamen karşılıksız işlemi yapılması halinde oluşacaktır. Somut olayda müşteki tarafından anılan çek bankaya ibraz edilmiş ve ibrazında ise banka tarafından karşılıksızdır işlemi yapılmıştır. Tüm bu hususlar birlikte dikkate alındığında sanığın, isnat edilen suçu işlediği sabit olup, 5941 sayılı Kanun'a muhalefet suçundan cezalandırılması ve koruma tedbiri olarak çek düzenleme ve çek hesabı açma yasağına karar verilmesi gerekmektedir.

5. Bununla birlikte 15 Temmuz 2016 tarih ve 6728 sayılı Yatırım Ortamının İyileştirilmesi Amacıyla Bazı Kanunlarda değişiklik yapılmasına Dair Kanun'a göre 5941 sayılı Çek Kanunu'nda karşılıksız çek düzenleme suçu hüküm altına alınmıştır. Böylece 5941 sayılı Çek Kanunu'nun 5. Maddesine göre çekle ilgili olarak karşılıksızdır işlemi yapılmasına sebebiyet veren kişi hakkında koruma tedbiri (çek düzenleme ve çek hesabı açma yasağı) ve ceza yaptırımı öngörülmüştür.

   Ayrıca 5941 sayılı Kanunu'nun 5. Maddesine göre: "Bu davalar çekin tahsil için bankaya ibraz edildiği veya çek hesabının açıldığı banka şubesinin bulunduğu yer ya da hesap sahibinin yahut şikayetçinin, yerleşim yeri mahkemesinde görülür." denilmektedir. Bu doğrultuda değerlendirme yapıldığında Sayın Mahkemenizin yetkili olduğu sabittir.

6. Sanığın, 5941 sayılı Kanuna muhalefet etmek suretiyle karşılıksız çek keşide etmiş olması ve anılan hükümlerdeki yasal unsurların vuku bulması ve müştekinin çek bedelini tahsil etmesinin mümkün olmaması sebepleriyle işbu şikayet yoluna başvurma, sanığın, 5941 sayılı Kanuna muhalefet suçundan cezalandırılmasını ve sanık hakkında koruma tedbirlerine başvurulmasını talep etme zaruriyeti hasıl olmuştur.

HUKUKİ NEDENLER : 5941 sayılı Kanun, 5237 sayılı TCK, 5271 sayılı CMK ve ilgili sair mevzuat hükümleri.

HUKUKİ DELİLLER :
   • "{{instrument.serialNo}}" seri numaralı, {{instrument.issueDate}} keşide tarihli, {{instrument.amount}} {{instrument.currency}} ({{instrument.amountText}}) bedelli çek,
   • Bilirkişi, yemin ve her türlü yasal delil.

NETİCE VE İSTEM : Yukarıda izah olunan ve re'sen dikkate alınacak nedenlerle:

1. Çekte karşılıksız işlemine sebebiyet vermek suçunu işleyen sanık aleyhine gerekli kovuşturmanın yapılarak 6728 sayılı Kanun ile yapılan son değişiklik neticesinde 5941 sayılı Kanuna muhalefet suçunu işlemiş olması sebebiyle sanığın atılı suçtan CEZALANDIRILMASINA ve hakkında KORUMA TEDBİRLERİNİN UYGULANMASINA,

2. Yargılama gideri ve vekâlet ücretinin karşı tarafa yükletilmesine karar verilmesini saygılarımızla bilvekale talep ederiz.

                                                    {{filingDate}}

                                                    Müşteki Vekili
                                                    {{lawyerNames}}
`
    };
  }

  /**
   * Karşılıksız Çek Şikayet Dilekçesi Oluştur
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TemplateEngineService.generateKarsiliksizCekSikayetFromCase()
  /// </remarks>
  generateKarsiliksizCekSikayet(data: TemplateData, drawerIsCompany = false): GeneratedDocument {
    const template = this.templates.get('KARSILIKSIZ_CEK_SIKAYET');
    if (!template) {
      throw new Error('Karşılıksız çek şikayet şablonu bulunamadı');
    }
    return {
      title: 'KARŞILIKSIZ ÇEK ŞİKAYET DİLEKÇESİ',
      content: this.renderTemplate(drawerIsCompany ? { ...template, content: companyDrawerComplaint(template.content) } : template, {
        ...data, lawyers: data.lawyers.length > 0 ? data.lawyers : [{ ...MISSING_LAWYER, barNumber: '', barCity: '' }],
        filingDate: turkeyToday(), // imza günü belgenin üretildiği gündür; takip günü suçtan önce olabilir
      }),
      format: 'text',
      templateCode: 'KARSILIKSIZ_CEK_SIKAYET'
    };
  }

  /**
   * Case ID'den Karşılıksız Çek Şikayet Dilekçesi Oluştur
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TemplateEngineController.generateKarsiliksizCekSikayetFromCase() → GET /template-engine/karsiliksiz-cek/case/:caseId
  /// - TemplateEngineController.previewKarsiliksizCekSikayet() → GET /template-engine/karsiliksiz-cek/case/:caseId/preview
  /// - TemplateEngineController.downloadKarsiliksizCekSikayet() → GET /template-engine/karsiliksiz-cek/case/:caseId/download
  /// - RelatedLawsuitsService.generateKarsiliksizCekSikayet() → ilgili dava şikayet dilekçesi üretimi
  /// </remarks>
  async generateKarsiliksizCekSikayetFromCase(caseId: string, tenantId?: string, actorUserId?: string, format = 'TEXT', instrumentId?: string): Promise<GeneratedDocument> {
    const caseData = await this.getCaseData(caseId, tenantId, { actorUserId, document: 'KARSILIKSIZ_CEK_SIKAYET', format });
    
    // Çek bilgisi kontrolü
    const check = caseData.instrumentInfo?.type === 'CEK' ? pickComplaintCheck(caseData.instrumentInfos ?? [], instrumentId) : undefined;
    if (!check) {
      // Y-1: iş kuralı reddi 500 değil 400'dür. Çek kaydı olduğu hâlde dilekçeye konu değilse "bulunamadı" denmez.
      const recordedChecks = await this.prisma.caseInstrument.count({ where: { caseId, instrumentType: 'CEK' } });
      throw new BadRequestException(
        recordedChecks > 0
          ? 'Dosyada çek kaydı var; ancak bu dilekçe yalnız ilk kıymetli evrakı çek olan kambiyo dosyasında otomatik hazırlanır'
          : 'Bu dosyada çek bilgisi bulunamadı',
      );
    }
    
    const { drawer, isCompany, warnings } = await this.complaintDrawerOf(caseId, tenantId!, caseData.debtors, check);
    const document = this.generateKarsiliksizCekSikayet({ ...caseData, instrumentInfo: check, instrumentInfos: [check], debtors: [drawer] }, isCompany);
    return { ...this.withIdentityNotice(document, caseData), ...(warnings.length > 0 ? { warnings } : {}) };
  }

  /**
   * Şikâyet edilecek kişi çeki düzenleyendir (5941 s.K. m. 5): dosyanın ilk borçlusu sayılmaz. Suçun kurucu bilgileri (karşılıksızdır
   * işlemi, dayanağı yazılı ve süresindeki ibraz günü) ya da düzenleyen kayıtlı değilse dilekçe eksikleri söyleyerek durur. Şirket çekinde sanık
   * gerçek kişidir (m. 5/2); programda kayıtlı olmadığından yeri boş bırakılır ve kullanıcı uyarılır.
   */
  /// <remarks>Çağrıldığı yerler: TemplateEngineService.generateKarsiliksizCekSikayetFromCase().</remarks>
  private async complaintDrawerOf(caseId: string, tenantId: string, debtors: TemplateData['debtors'], check: TemplateInstrumentInfo): Promise<{ drawer: TemplateData['debtors'][number]; isCompany: boolean; warnings: string[] }> {
    const rows = await this.prisma.caseDebtor.findMany({
      where: { caseId, case: { tenantId }, lifecycleStatus: 'ACTIVE' },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], // getCaseData() ile aynı sıra
      select: { role: true, debtor: { select: { name: true, type: true, tckn: true, vkn: true, identityNo: true, deceasedName: true, deceasedTckn: true } } },
    });
    const index = checkDrawerIndex(rows, check);
    const problems = complaintCheckProblems(check);
    const missing = [
      ...problems.missing,
      ...(index === null ? ['çeki düzenleyen kişi (borçlulardan hangisinin keşideci olduğu)'] : []),
      ...(index !== null && rows[index].debtor.type === 'ESTATE' ? ['çeki düzenleyen kişi ölmüş (borçlu tereke olarak kayıtlı); ölen hakkında ceza şikâyeti hazırlanmaz'] : []),
    ];
    if (missing.length > 0) {
      throw new BadRequestException({ code: 'CEK_SIKAYETI_BILGISI_EKSIK', message: `Şikâyet dilekçesi hazırlanmadı. Dosyada eksik ya da çelişkili bilgi: ${missing.join('; ')}. Çek ve borçlu kaydını tamamlayıp yeniden deneyin.`, eksikler: missing });
    }
    const drawer = debtors[index!];
    const isCompany = rows[index!].debtor.type !== 'INDIVIDUAL';
    return { drawer, isCompany, warnings: [...(isCompany ? [companyAccusedWarning(drawer.name)] : []), ...problems.warnings] };
  }

  /**
   * Karşılıksız Çek Şikayet Dilekçesi Word (DOCX) formatında oluştur
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TemplateEngineController.downloadKarsiliksizCekSikayetWord() → GET /template-engine/karsiliksiz-cek/case/:caseId/word
  /// - RelatedLawsuitsService.generateKarsiliksizCekSikayetWord() → ilgili dava Word üretimi
  /// </remarks>
  async generateKarsiliksizCekSikayetWord(caseId: string, tenantId?: string, actorUserId?: string, instrumentId?: string): Promise<Buffer> {
    const doc = await this.generateKarsiliksizCekSikayetFromCase(caseId, tenantId, actorUserId, 'DOCX', instrumentId);
    return this.textToWord(doc.content, doc.title);
  }

  // ==================== DİLEKÇELERİN TARAFLARI ====================

  /** Dilekçenin borçlu tarafları; çok borçlu dosyada kullanıcının seçtikleri (D04-Y04). */
  /// <remarks>
  /// Çağrıldığı yerler: generateItirazinIptaliFromCase(), generateTasarrufunIptaliFromCase(), generateDolandiricilikSucDuyurusuFromCase()
  /// </remarks>
  private async petitionDebtorsOf(caseId: string, tenantId: string | undefined, debtors: TemplateData['debtors'], caseDebtorIds?: readonly string[]): Promise<TemplateData['debtors']> {
    if (debtors.length < 2 && !caseDebtorIds?.length) return debtors;
    const rows = await this.prisma.caseDebtor.findMany({
      where: { caseId, case: { tenantId }, lifecycleStatus: 'ACTIVE' },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], // getCaseData() ile aynı sıra
      select: { id: true, debtor: { select: { name: true } } },
    });
    return pickPetitionDebtors(rows, caseDebtorIds).map((index) => debtors[index]);
  }

  /**
   * Dilekçede yazılan alacak: seçilen borçlulardan (seçim yoksa etkin borçlulardan) en az birinin sorumlu olduğu kalemlerin talebi; yalnız
   * pasif borçludan istenen kalem yazılmaz. Paylı ya da tavanlı kalem ancak bütün borçlular seçiliyse ve tavanların toplamı kalemi
   * karşılıyorsa tamamıyla yazılır; öteki hâlde dilekçe durur. Takip sonrası faiz kaydı takipte istenmiş tutar değildir, yazılmaz.
   */
  /// <remarks>Çağrıldığı yerler: üç dilekçenin üreticisi; borçlu seçimi petitionDebtorsOf() ile denetlendikten sonra.</remarks>
  private async petitionClaimTotal(caseId: string, tenantId: string | undefined, total: number, caseDebtorIds?: readonly string[]): Promise<number> {
    const debtors = await this.prisma.caseDebtor.findMany({ where: { caseId, case: { tenantId } }, select: { id: true, debtorId: true, lifecycleStatus: true } });
    const chosen = debtors.filter((row) => (caseDebtorIds?.length ? caseDebtorIds.includes(row.id) : row.lifecycleStatus === 'ACTIVE'));
    const recorded = await this.prisma.claimItem.findMany({
      where: { caseId, tenantId },
      include: { liabilitySets: { where: { status: 'ACTIVE', mode: 'CAPPED' }, select: { parties: { select: { limitAmount: true, unlimited: true } } } } },
    });
    const items = recorded.filter((item) => item.itemType !== 'POST_INTEREST');
    const requested = items.length === recorded.length ? total : filingClaimsOf({ claimItems: items, currency: 'TRY' }).totals.total;
    if (chosen.length === 0) return requested;
    const everyone = chosen.length === debtors.length;
    const own = claimItemsOfDebtors(items.map((item) => {
      const shared = !item.isAllDebtorsLiable && item.liableDebtorIds.length === 0;
      const covered = item.liabilitySets.every(({ parties }) => parties.some((party) => party.unlimited) ||
        parties.reduce((sum, party) => sum + Number(party.limitAmount ?? 0), 0) >= Number(item.demandedAmount ?? item.amount ?? 0));
      return everyone && shared && covered ? { ...item, isAllDebtorsLiable: true } : item;
    }), chosen.map(({ debtorId }) => debtorId));
    if (own instanceof BadRequestException) throw own;
    return own ? filingClaimsOf({ claimItems: own, currency: 'TRY' }).totals.total : requested;
  }

  /** Dilekçe başlığındaki taraf bölümü: tek taraf numarasız, birden çoğu numaralı; her birinin adresi altında. */
  /// <remarks>Çağrıldığı yerler: üç dilekçenin üreticisi.</remarks>
  private petitionParties(parties: ReadonlyArray<{ name: string; address?: string }>, blankName: string, blankAddress: string, numbered = parties.length > 1): string {
    const pad = ' '.repeat(18);
    const rows = parties.length > 0 ? parties : [{ name: '', address: '' }];
    return rows.map(({ name, address }, index) => (numbered ? `${index === 0 ? '' : pad}${index + 1}. ${name || blankName}\n${pad}   ${address || blankAddress}` : `${name || blankName}\n${pad}${address || blankAddress}`)).join('\n');
  }

  // ==================== İTİRAZIN İPTALİ DİLEKÇESİ ====================

  /**
   * İtirazın İptali Dava Dilekçesi şablonu
   */
  getItirazinIptaliTemplate(): string {
    return `
                              {{MAHKEME_ADI}}

DAVACI          : {{DAVACI_TARAFI}}
                  
VEKİLİ          : {{VEKIL_ADI}}
                  {{VEKIL_ADRES}}
                  
DAVALI          : {{DAVALI_TARAFI}}

KONU            : İtirazın iptali ve icra inkâr tazminatı talebidir.

DAVA DEĞERİ     : {{DAVA_DEGERI}} TL

AÇIKLAMALAR     :

1. Müvekkilimiz, davalıdan olan {{ALACAK_TUTARI}} TL alacağının tahsili için {{ICRA_DAIRESI}} {{DOSYA_NO}} sayılı dosyası ile icra takibi başlatmıştır.

2. Davalı borçlu, ödeme emrinin tebliği üzerine {{ITIRAZ_TARIHI}} tarihinde borca itiraz etmiştir.

3. Davalının itirazı haksız ve kötü niyetlidir. Şöyle ki;
   {{ITIRAZ_NEDENLERI}}

4. Alacağımız {{ALACAK_KAYNAGI}} kaynaklı olup, belgelerle sabittir.

5. İİK m. 67 gereğince itirazın iptali ile birlikte, davalının %20'den az olmamak üzere icra inkâr tazminatına mahkum edilmesini talep etmekteyiz.

HUKUKİ NEDENLER : İİK m. 67, HMK, TBK ve ilgili mevzuat.

DELİLLER        : 
- İcra dosyası ({{ICRA_DAIRESI}} {{DOSYA_NO}})
- Ödeme emri ve tebliğ belgesi
- İtiraz dilekçesi
- {{DIGER_DELILLER}}
- Bilirkişi incelemesi
- Tanık beyanları
- Yemin
- Her türlü yasal delil

SONUÇ VE İSTEM  : Yukarıda açıklanan nedenlerle;

1. Davalının {{ICRA_DAIRESI}} {{DOSYA_NO}} sayılı icra dosyasına yaptığı İTİRAZIN İPTALİNE,

2. Takibin devamına,

3. Davalının %20'den az olmamak üzere İCRA İNKÂR TAZMİNATINA mahkum edilmesine,

4. Yargılama giderleri ve vekalet ücretinin davalıya yükletilmesine,

karar verilmesini saygılarımızla arz ve talep ederiz. {{TARIH}}

                                                    Davacı Vekili
                                                    {{VEKIL_ADI}}
                                                    {{BARO_SICIL}}
`;
  }

  /**
   * İtirazın İptali Dilekçesi oluştur
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TemplateEngineController.generateItirazinIptaliFromCase() → GET /template-engine/itirazin-iptali/case/:caseId
  /// - TemplateEngineController.previewItirazinIptali() → GET /template-engine/itirazin-iptali/case/:caseId/preview
  /// </remarks>
  async generateItirazinIptaliFromCase(caseId: string, tenantId?: string, caseDebtorIds?: readonly string[]): Promise<{ title: string; content: string }> {
    const caseData = await this.getCaseDataForOfficialTotals(caseId, tenantId, 'PETITION', 'TEXT');
    
    const template = this.getItirazinIptaliTemplate();
    const today = new Date().toLocaleDateString('tr-TR', { timeZone: 'Europe/Istanbul' });
    
    const davalilar = (await this.petitionDebtorsOf(caseId, tenantId, caseData.debtors, caseDebtorIds)).map((debtor) => ({ name: debtor.name, address: fullAddressLine(debtor) }));
    const claimTotal = await this.petitionClaimTotal(caseId, tenantId, caseData.totals.total, caseDebtorIds);
    const vekil = caseData.lawyers[0];
    
    const content = template
      .replace('{{MAHKEME_ADI}}', () => `${caseData.executionOffice.city} ASLİYE HUKUK MAHKEMESİ'NE`)
      .replace('{{DAVACI_TARAFI}}', () => this.petitionParties(caseData.creditors, '[DAVACI ADI]', '[DAVACI ADRESİ]'))
      .replace(/{{VEKIL_ADI}}/g, () => vekil ? formatLawyerTitled(vekil.name, ' ') : '[VEKİL ADI]')
      .replace('{{VEKIL_ADRES}}', () => vekil?.address || '[VEKİL ADRESİ]')
      .replace('{{DAVALI_TARAFI}}', () => this.petitionParties(davalilar, '[DAVALI ADI]', '[DAVALI ADRESİ]'))
      .replace('{{DAVA_DEGERI}}', () => this.formatMoney(claimTotal))
      .replace('{{ALACAK_TUTARI}}', () => this.formatMoney(claimTotal))
      .replace(/{{ICRA_DAIRESI}}/g, () => caseData.executionOffice.name)
      .replace(/{{DOSYA_NO}}/g, () => caseData.executionNumber || '[İCRA DOSYA NO]')
      .replace('{{ITIRAZ_TARIHI}}', '[İTİRAZ TARİHİ]')
      .replace('{{ITIRAZ_NEDENLERI}}', '[İtiraz nedenleri ve çürütülmesi]')
      .replace('{{ALACAK_KAYNAGI}}', () => caseData.caseType === 'KAMBIYO' ? 'kambiyo senedi' : 'sözleşme')
      .replace('{{DIGER_DELILLER}}', () => caseData.instrumentInfo ? `${caseData.instrumentInfo.type === 'CEK' ? 'Çek' : 'Senet'} fotokopisi` : 'Sözleşme ve faturalar')
      .replace('{{TARIH}}', () => today)
      .replace('{{BARO_SICIL}}', () => vekil?.barNumber ? `${vekil.barCity} Barosu ${vekil.barNumber}` : '');
    
    return {
      title: `İtirazın İptali Dilekçesi - ${caseData.fileNumber}`,
      content,
    };
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TemplateEngineController.downloadItirazinIptaliWord() → GET /template-engine/itirazin-iptali/case/:caseId/word
  /// </remarks>
  async generateItirazinIptaliWord(caseId: string, tenantId?: string, caseDebtorIds?: readonly string[]): Promise<Buffer> {
    const doc = await this.generateItirazinIptaliFromCase(caseId, tenantId, caseDebtorIds);
    return this.textToWord(doc.content, 'İtirazın İptali Dilekçesi'); // mahkemeye giden belgede büro numarası yazılmaz
  }


  // ==================== TASARRUFUN İPTALİ DİLEKÇESİ ====================

  /**
   * Tasarrufun İptali Dava Dilekçesi şablonu
   */
  getTasarrufunIptaliTemplate(): string {
    return `
                              {{MAHKEME_ADI}}

DAVACI          : {{DAVACI_TARAFI}}
                  
VEKİLİ          : {{VEKIL_ADI}}
                  {{VEKIL_ADRES}}
                  
DAVALILAR       : {{BORCLU_TARAFI}}
                  
                  {{DAVALI_2_SIRA}}. {{DAVALI_2_ADI}} (Tasarrufu Alan 3. Kişi)
                     {{DAVALI_2_ADRES}}

KONU            : Tasarrufun iptali talebidir. (İİK m. 277-284)

DAVA DEĞERİ     : {{DAVA_DEGERI}} TL

AÇIKLAMALAR     :

1. Müvekkilimizin, davalı borçlu {{DAVALI_1_ADI}}'dan {{ALACAK_TUTARI}} TL alacağı bulunmaktadır. Bu alacak için {{ICRA_DAIRESI}} {{DOSYA_NO}} sayılı dosyası ile icra takibi başlatılmıştır.

2. Yapılan haciz işlemlerinde borçlunun haczi kabil malvarlığı bulunamamış ve {{ACIZ_BELGESI_TARIHI}} tarihli aciz belgesi düzenlenmiştir.

3. Ancak borçlu, alacaklılardan mal kaçırmak amacıyla {{TASARRUF_TARIHI}} tarihinde {{TASARRUF_KONUSU}} üzerindeki haklarını davalı {{DAVALI_2_ADI}}'a devretmiştir.

4. Bu tasarruf İİK m. 278 kapsamında iptal edilebilir niteliktedir. Şöyle ki;
   - Tasarruf, borçlunun aciz halinde iken yapılmıştır.
   - Tasarruf, karşılıksız veya düşük bedelle yapılmıştır.
   - Tasarrufun yapıldığı kişi, borçlunun mali durumunu bilmektedir.
   {{EK_IPTAL_NEDENLERI}}

5. Tasarruf {{TASARRUF_TARIHI}} tarihinde yapılmıştır. İİK m. 284 gereğince iptal davası hakkı, tasarrufun yapıldığı tarihten itibaren beş yıl geçmekle düşer.

HUKUKİ NEDENLER : İİK m. 277-284, TBK, HMK ve ilgili mevzuat.

DELİLLER        : 
- İcra dosyası ({{ICRA_DAIRESI}} {{DOSYA_NO}})
- Aciz belgesi
- Tapu kayıtları / Ticaret sicil kayıtları
- Tasarrufa ilişkin belgeler
- Tanık beyanları
- Bilirkişi incelemesi
- Her türlü yasal delil

SONUÇ VE İSTEM  : Yukarıda açıklanan nedenlerle;

1. Davalı borçlu {{DAVALI_1_ADI}}'ın {{TASARRUF_TARIHI}} tarihinde {{TASARRUF_KONUSU}} üzerinde yaptığı TASARRUFUN İPTALİNE,

2. Müvekkilimizin {{ALACAK_TUTARI}} TL alacağı ile fer'ileri için {{TASARRUF_KONUSU}} üzerinde cebri icra yapılmasına izin verilmesine,

3. Yargılama giderleri ve vekalet ücretinin davalılara yükletilmesine,

karar verilmesini saygılarımızla arz ve talep ederiz. {{TARIH}}

                                                    Davacı Vekili
                                                    {{VEKIL_ADI}}
                                                    {{BARO_SICIL}}
`;
  }

  /**
   * Tasarrufun İptali Dilekçesi oluştur
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TemplateEngineController.generateTasarrufunIptaliFromCase() → GET /template-engine/tasarrufun-iptali/case/:caseId
  /// - TemplateEngineController.previewTasarrufunIptali() → GET /template-engine/tasarrufun-iptali/case/:caseId/preview
  /// </remarks>
  async generateTasarrufunIptaliFromCase(caseId: string, tenantId?: string, caseDebtorIds?: readonly string[]): Promise<{ title: string; content: string }> {
    const caseData = await this.getCaseDataForOfficialTotals(caseId, tenantId, 'PETITION', 'TEXT');
    
    const template = this.getTasarrufunIptaliTemplate();
    const today = new Date().toLocaleDateString('tr-TR', { timeZone: 'Europe/Istanbul' });
    
    const borclular = (await this.petitionDebtorsOf(caseId, tenantId, caseData.debtors, caseDebtorIds)).map((debtor) => ({ name: debtor.name, address: fullAddressLine(debtor) }));
    const claimTotal = await this.petitionClaimTotal(caseId, tenantId, caseData.totals.total, caseDebtorIds);
    const vekil = caseData.lawyers[0];
    
    const content = template
      .replace('{{MAHKEME_ADI}}', () => `${caseData.executionOffice.city} ASLİYE HUKUK MAHKEMESİ'NE`)
      .replace('{{DAVACI_TARAFI}}', () => this.petitionParties(caseData.creditors, '[DAVACI ADI]', '[DAVACI ADRESİ]'))
      .replace(/{{VEKIL_ADI}}/g, () => vekil ? formatLawyerTitled(vekil.name, ' ') : '[VEKİL ADI]')
      .replace('{{VEKIL_ADRES}}', () => vekil?.address || '[VEKİL ADRESİ]')
      .replace('{{BORCLU_TARAFI}}', () => this.petitionParties(borclular.map(({ name, address }) => ({ name: `${name || '[BORÇLU ADI]'} (Borçlu)`, address })), '[BORÇLU ADI]', '[BORÇLU ADRESİ]', true))
      .replace('{{DAVALI_2_SIRA}}', () => String(Math.max(borclular.length, 1) + 1))
      .replace(/{{DAVALI_1_ADI}}/g, () => borclular.map(({ name }) => name).filter(Boolean).join(', ') || '[BORÇLU ADI]')
      .replace(/{{DAVALI_2_ADI}}/g, '[3. KİŞİ ADI]')
      .replace('{{DAVALI_2_ADRES}}', '[3. KİŞİ ADRESİ]')
      .replace(/{{DAVA_DEGERI}}/g, () => this.formatMoney(claimTotal))
      .replace(/{{ALACAK_TUTARI}}/g, () => this.formatMoney(claimTotal))
      .replace(/{{ICRA_DAIRESI}}/g, () => caseData.executionOffice.name)
      .replace(/{{DOSYA_NO}}/g, () => caseData.executionNumber || '[İCRA DOSYA NO]')
      .replace('{{ACIZ_BELGESI_TARIHI}}', '[ACİZ BELGESİ TARİHİ]')
      .replace(/{{TASARRUF_TARIHI}}/g, '[TASARRUF TARİHİ]')
      .replace(/{{TASARRUF_KONUSU}}/g, '[TASARRUF KONUSU - Taşınmaz/Araç/Hisse vb.]')
      .replace('{{EK_IPTAL_NEDENLERI}}', '')
      .replace('{{TARIH}}', () => today)
      .replace('{{BARO_SICIL}}', () => vekil?.barNumber ? `${vekil.barCity} Barosu ${vekil.barNumber}` : '');
    
    return {
      title: `Tasarrufun İptali Dilekçesi - ${caseData.fileNumber}`,
      content,
    };
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TemplateEngineController.downloadTasarrufunIptaliWord() → GET /template-engine/tasarrufun-iptali/case/:caseId/word
  /// </remarks>
  async generateTasarrufunIptaliWord(caseId: string, tenantId?: string, caseDebtorIds?: readonly string[]): Promise<Buffer> {
    const doc = await this.generateTasarrufunIptaliFromCase(caseId, tenantId, caseDebtorIds);
    return this.textToWord(doc.content, 'Tasarrufun İptali Dilekçesi');
  }

  // ==================== DOLANDIRICILIK SUÇ DUYURUSU ====================

  /**
   * Dolandırıcılık Suç Duyurusu şablonu
   */
  getDolandiricilikSucDuyurusuTemplate(): string {
    return `
                    {{SAVCILIK_ADI}}

ŞİKAYETÇİ       : {{SIKAYETCI_TARAFI}}
                  
VEKİLİ          : {{VEKIL_ADI}}
                  {{VEKIL_ADRES}}
                  
ŞÜPHELİ         : {{SUPHELI_TARAFI}}

SUÇ             : Dolandırıcılık (TCK m. 157-158)

SUÇ TARİHİ      : {{SUC_TARIHI}}

AÇIKLAMALAR     :

1. Şüpheli {{SUPHELI_ADI}}, müvekkilimizi hileli davranışlarla aldatarak {{ZARAR_TUTARI}} TL zarara uğratmıştır.

2. Olayın gelişimi şu şekildedir:
   {{OLAY_OZETI}}

3. Şüpheli, baştan itibaren borcunu ödememe niyetinde olup, müvekkilimizi kandırmak için çeşitli hileli davranışlarda bulunmuştur:
   {{HILELI_DAVRANISLAR}}

4. Müvekkilimiz, şüphelinin bu hileli davranışlarına güvenerek {{ZARAR_TUTARI}} TL tutarında zarara uğramıştır.

5. Şüphelinin eylemi TCK m. 157'de düzenlenen dolandırıcılık suçunu oluşturmaktadır.

HUKUKİ NEDENLER : TCK m. 157-158, CMK ve ilgili mevzuat.

DELİLLER        : 
- Sözleşme ve yazışmalar
- Banka dekontları / Havale makbuzları
- Tanık beyanları
- Her türlü yasal delil

SONUÇ VE İSTEM  : Yukarıda açıklanan nedenlerle;

1. Şüpheli hakkında DOLANDIRICILIK suçundan soruşturma başlatılmasını,

2. Şüphelinin tutuklanmasını,

3. Şüphelinin malvarlığı üzerine tedbir konulmasını,

4. Kamu davası açılmasını,

saygılarımızla arz ve talep ederiz. {{TARIH}}

                                                    Şikayetçi Vekili
                                                    {{VEKIL_ADI}}
                                                    {{BARO_SICIL}}
`;
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TemplateEngineController.generateDolandiricilikFromCase() → GET /template-engine/dolandiricilik/case/:caseId
  /// - TemplateEngineController.previewDolandiricilik() → GET /template-engine/dolandiricilik/case/:caseId/preview
  /// </remarks>
  async generateDolandiricilikSucDuyurusuFromCase(caseId: string, tenantId?: string, caseDebtorIds?: readonly string[]): Promise<{ title: string; content: string }> {
    const caseData = await this.getCaseDataForOfficialTotals(caseId, tenantId, 'PETITION', 'TEXT');
    
    const template = this.getDolandiricilikSucDuyurusuTemplate();
    const today = new Date().toLocaleDateString('tr-TR', { timeZone: 'Europe/Istanbul' });
    
    const supheliler = (await this.petitionDebtorsOf(caseId, tenantId, caseData.debtors, caseDebtorIds)).map((debtor) => ({ name: debtor.name, address: fullAddressLine(debtor) }));
    const claimTotal = await this.petitionClaimTotal(caseId, tenantId, caseData.totals.total, caseDebtorIds);
    const vekil = caseData.lawyers[0];
    
    const content = template
      .replace('{{SAVCILIK_ADI}}', () => `${caseData.executionOffice.city} CUMHURİYET BAŞSAVCILIĞI'NA`)
      .replace('{{SIKAYETCI_TARAFI}}', () => this.petitionParties(caseData.creditors, '[ŞİKAYETÇİ ADI]', '[ŞİKAYETÇİ ADRESİ]'))
      .replace(/{{VEKIL_ADI}}/g, () => vekil ? formatLawyerTitled(vekil.name, ' ') : '[VEKİL ADI]')
      .replace('{{VEKIL_ADRES}}', () => vekil?.address || '[VEKİL ADRESİ]')
      .replace('{{SUPHELI_TARAFI}}', () => this.petitionParties(supheliler, '[ŞÜPHELİ ADI]', '[ŞÜPHELİ ADRESİ]'))
      .replace(/{{SUPHELI_ADI}}/g, () => supheliler.map(({ name }) => name).filter(Boolean).join(', ') || '[ŞÜPHELİ ADI]')
      .replace('{{SUC_TARIHI}}', '[SUÇ TARİHİ]')
      .replace(/{{ZARAR_TUTARI}}/g, () => this.formatMoney(claimTotal))
      .replace('{{OLAY_OZETI}}', '[Olayın detaylı anlatımı]')
      .replace('{{HILELI_DAVRANISLAR}}', '[Hileli davranışların listesi]')
      .replace('{{TARIH}}', () => today)
      .replace('{{BARO_SICIL}}', () => vekil?.barNumber ? `${vekil.barCity} Barosu ${vekil.barNumber}` : '');
    
    return {
      title: `Dolandırıcılık Suç Duyurusu - ${caseData.fileNumber}`,
      content,
    };
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TemplateEngineController.downloadDolandiricilikWord() → GET /template-engine/dolandiricilik/case/:caseId/word
  /// </remarks>
  async generateDolandiricilikSucDuyurusuWord(caseId: string, tenantId?: string, caseDebtorIds?: readonly string[]): Promise<Buffer> {
    const doc = await this.generateDolandiricilikSucDuyurusuFromCase(caseId, tenantId, caseDebtorIds);
    return this.textToWord(doc.content, 'Dolandırıcılık Suç Duyurusu');
  }

  // ==================== MERKEZI DOKÜMAN ÜRETİM SERVİSİ ====================

  /**
   * Case ID bazlı doküman üretimi - Eski Takipler ve Yeni Takip ekranlarından çağrılabilir
   * Cache sistemi ile aynı veri için tekrar üretim yapılmaz
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TemplateEngineController.generateDocumentFromCase() → POST /template-engine/cases/:caseId/documents/:format (merkezi doküman üretimi)
  /// </remarks>
  async generateDocumentFromCase(
    caseId: string,
    format: 'DOCX' | 'PDF' | 'XML',
    documentType: 'takip-talebi' | 'odeme-emri' | 'icra-emri' = 'takip-talebi',
    templateVersion: string = 'v1',
    tenantId?: string,
    actorUserId?: string,
  ): Promise<{ buffer: Buffer; artifact?: any; fromCache: boolean; selection?: ProceedingSelection }> {
    if (!['DOCX', 'PDF', 'XML'].includes(format)) throw unknownDocumentFormatError(); // hiçbir okuma, kayıt ya da iz oluşmadan
    // 1. Case verisini çek (Y-60: müvekkil numarasına erişim kararı ve izi burada BİR kez verilir; render aynı veriyi kullanır)
    const caseData = await this.getCaseDataForOfficialTotals(caseId, tenantId, this.knownDocumentType(documentType), format, this.identityAccess(documentType, format, actorUserId), actorUserId);
    
    // 2. Veri hash'i oluştur (cache key için)
    const dataHash = this.generateDataHash(caseData);
    
    // 3. Cache'de var mı kontrol et (tablo yoksa atla)
    try {
      // F02 P3 (owner kararı 08.11.2026): artefakt ↔ bağlı dosya ↔ aktör kiracı eşleşmesi bayraktan BAĞIMSIZ zorunlu. Önbellek
      // anahtarında kiracı yok (@@unique caseId…dataHash); başka kiracıya yazılmış satırın dosyası bu dosyanın aktörüne dönmez.
      const existingArtifact = await (this.prisma as any).documentArtifact?.findFirst({
        where: {
          caseId,
          ...artifactTenantMatch(tenantId),
          documentType: documentType.toUpperCase().replace(/-/g, '_'),
          format,
          templateVersion,
          dataHash,
          status: 'READY',
        },
      });
      
      if (existingArtifact && existingArtifact.filePath) {
        // Cache'den döndür
        this.logger.log(`[DocumentGeneration] Cache hit: ${caseId}/${documentType}/${format}`);
        try {
          const fs = await import('fs/promises');
          const buffer = await fs.readFile(existingArtifact.filePath);
          return { buffer, artifact: existingArtifact, fromCache: true };
        } catch (err) {
          // Dosya bulunamadı, yeniden üret
          this.logger.warn(`[DocumentGeneration] Cache file not found, regenerating: ${existingArtifact.filePath}`);
        }
      }
    } catch (cacheError) {
      // Cache tablosu yoksa veya hata varsa devam et
      this.logger.warn(`[DocumentGeneration] Cache check skipped (table may not exist): ${cacheError}`);
    }
    
    // 4. Yeni doküman üret
    this.logger.log(`[DocumentGeneration] Generating: ${caseId}/${documentType}/${format}`);
    
    let buffer: Buffer;
    
    switch (format) {
      case 'DOCX':
        buffer = await this.renderCaseWord(caseData, documentType);
        break;
      case 'PDF':
        buffer = await this.renderCasePdf(caseData, documentType);
        break;
      case 'XML':
        const xmlContent = this.renderCaseXml(caseData, documentType);
        buffer = Buffer.from(xmlContent, 'utf-8');
        break;
      default:
        throw unknownDocumentFormatError();
    }
    
    // 5. K3-L Faz 2: ÜRETİM KAYDI (kabul kaydı DEĞİL) — DocumentArtifact + denetim. EN İYİ ÇABA: kayıt/denetim yazım
    //    hatası üretimi engellemez (garanti değildir). Satır, bu anahtarla (dosya, tür, biçim, şablon sürümü, veri
    //    hash'i) İLK üretimi temsil eder: contentHash / generatedAt / createdById ilk üretime aittir ve ASLA
    //    güncellenmez; sonraki her üretimin contentHash'i DOCUMENT_GENERATED denetim kaydındadır. Dosya içeriği
    //    depolanmaz (filePath yok): `READY` yalnız "üretildi" demektir — indirilebilir dosya ya da adliye/UYAP
    //    kabulü ANLAMINA GELMEZ. Kayıt yalnız bu uçta tutulur; GET belge uçları kayıt yazmaz (backlog).
    const artifact = await this.recordDocumentArtifact({
      tenantId,
      caseId,
      documentType: documentType.toUpperCase().replace(/-/g, '_'),
      format,
      templateVersion,
      dataHash,
      buffer,
      fileName: `${documentType}-${caseId}.${format.toLowerCase()}`,
      actorUserId,
      proceedingSelection: caseData.proceedingSelection,
      calculationRecordId: caseData.calculationRecordId,
    });

    return { buffer, artifact, fromCache: false, selection: caseData.proceedingSelection };
  }

  private async recordDocumentArtifact(input: {
    tenantId?: string;
    caseId: string;
    documentType: string;
    format: 'DOCX' | 'PDF' | 'XML';
    templateVersion: string;
    dataHash: string;
    buffer: Buffer;
    fileName: string;
    actorUserId?: string;
    proceedingSelection?: ProceedingSelection;
    calculationRecordId?: string;
  }): Promise<any | undefined> {
    const contentHash = createHash('sha256').update(input.buffer).digest('hex');
    // Tipli erişim (tenant sayım envanteri çözümlesin); mock prisma'da model yoksa kayıt atlanır
    const client = this.prisma.documentArtifact;
    let artifact: any;
    if (client?.create && input.tenantId) {
      try {
        artifact =
          (await client.findFirst({
            where: {
              tenantId: input.tenantId,
              caseId: input.caseId,
              documentType: input.documentType,
              format: input.format,
              templateVersion: input.templateVersion,
              dataHash: input.dataHash,
            },
          })) ??
          (await client.create({
            data: {
              tenantId: input.tenantId,
              caseId: input.caseId,
              documentType: input.documentType,
              format: input.format,
              templateVersion: input.templateVersion,
              dataHash: input.dataHash,
              status: 'READY',
              fileSize: input.buffer.length,
              fileName: input.fileName,
              contentHash,
              generatedAt: new Date(),
              createdById: input.actorUserId,
            },
          }));
      } catch (err: any) {
        // Yarış: aynı anahtar bir başkasınca yazıldı → mevcut kayıt yeniden okunur; üretim engellenmez
        if (err?.code === 'P2002') {
          artifact = await client
            .findFirst({
              where: {
                tenantId: input.tenantId,
                caseId: input.caseId,
                documentType: input.documentType,
                format: input.format,
                templateVersion: input.templateVersion,
                dataHash: input.dataHash,
              },
            })
            .catch(() => undefined);
        } else {
          this.logger.warn(`[DocumentGeneration] artifact kaydı yazılamadı: ${err?.message ?? err}`);
        }
      }
    }
    if (input.tenantId) {
      await this.auditService.log({
        tenantId: input.tenantId,
        action: 'DOCUMENT_GENERATED',
        // Kayıt satırı yoksa (yazılamadı / model yok) denetim hedefi dosyadır — kimlik türü ile tutarlı
        entityType: artifact?.id ? 'DocumentArtifact' : 'Case',
        entityId: artifact?.id ?? input.caseId,
        userId: input.actorUserId,
        description: `Belge üretildi: ${input.documentType}/${input.format} (${input.templateVersion})`,
        metadata: {
          caseId: input.caseId,
          documentType: input.documentType,
          format: input.format,
          templateVersion: input.templateVersion,
          dataHash: input.dataHash,
          contentHash,
          fileSize: input.buffer.length,
          // Şablonun dayandığı takip yolu seçimi (explicit=false → açık seçim yoktu, ilamsız varsayıldı)
          takipYoluSecimi: input.proceedingSelection ?? null,
          ...(input.calculationRecordId ? { hesapKaydiId: input.calculationRecordId } : {}),
          // Biçim gerçek örnek belge / UYAP şemasıyla doğrulanmadı; bu kayıt ÜRETİM kaydıdır, kabul kaydı DEĞİL
          adliyeKabulu: 'DOGRULANMADI',
        },
      });
    }
    return artifact;
  }

  /**
   * Veri hash'i oluştur - cache key için
   */
  private generateDataHash(data: TemplateData): string {
    // K3-L Faz 2: render'a giren TÜM girdiler hash'e girer (eksik alan → bayat önbellek riski)
    const relevantData = {
      fileNumber: (data as any).fileNumber ?? null,
      creditors: data.creditors,
      debtors: data.debtors,
      lawyers: data.lawyers,
      claimItems: data.claimItems,
      totals: data.totals,
      executionOffice: data.executionOffice,
      ...(data.executionOfficeAccount ? { executionOfficeAccount: data.executionOfficeAccount } : {}),
      ...(data.cambioBankruptcy ? { cambioBankruptcy: true } : {}),
      caseType: data.caseType,
      subCategory: data.subCategory,
      executionPath: data.executionPath,
      proceedingSelection: data.proceedingSelection ?? null,
      ...(data.paymentOrderPath ? { paymentOrderPath: data.paymentOrderPath } : {}),
      ...(data.executionOrderPath ? { executionOrderPath: data.executionOrderPath } : {}),
      interestInfo: data.interestInfo,
      ...(data.fxClaim ? { fxClaim: data.fxClaim } : {}),
      ...(data.officialTextKey ? { officialText: documentTextDigest(data.officialTextKey) } : {}),
      instrumentInfos: data.instrumentInfos ?? null,
      courtInfo: data.courtInfo ?? null,
      leaseInfo: data.leaseInfo ?? null,
      collateralInfo: data.collateralInfo ?? null,
      ...(data.estateInfo ? { estateInfo: data.estateInfo } : {}),
      ...(data.penaltyNote ? { penaltyNote: data.penaltyNote } : {}),
      sablonSurumu: 'R06I-2', // şablon metni değişti: önceki metinle saklanmış belge yeniden verilmez
      filingDate: (data as any).filingDate ?? null,
      executionNumber: (data as any).executionNumber ?? null,
    };
    return createHash('sha256').update(JSON.stringify(relevantData)).digest('hex').substring(0, 16);
  }

  /**
   * Mevcut artifact'ları listele
   */
  async listDocumentArtifacts(caseId: string, tenantId: string): Promise<any[]> {
    // CLIENT-SEC-H1 (S4): tenant-scoped list. caseId TEK BAŞINA sorgulanmaz.
    // F02 P3 (owner 08.11.2026): bağlı dosya da aktör kiracısında olmalı (bayraktan bağımsız) — uyuşmaz satır listelenmez.
    const artifacts = await (this.prisma as any).documentArtifact.findMany({
      where: { caseId, ...artifactTenantMatch(tenantId) },
      orderBy: { createdAt: 'desc' },
    });
    if (artifacts.length === 0) return artifacts;
    const interestUnverified = await this.mayCarryUnverifiedInterest(caseId, tenantId);
    return artifacts.map((artifact: any) => ({ ...artifact, interestUnverified }));
  }

  /**
   * Soru 56-A: diskteki eski belgenin içeriği okunmaz. Dosyanın (iptal edilmişler dahil) bütün kalemleri "faiz işlemez" kayıtlı
   * değilse belge doğrulanmamış oran ya da faiz tutarı taşıyabilir sayılır ve uyarıyla iner.
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - listDocumentArtifacts(), downloadArtifact()
  /// </remarks>
  private async mayCarryUnverifiedInterest(caseId: string, tenantId: string): Promise<boolean> {
    if (interestAmountsVerified()) return false;
    const items = await this.prisma.claimItem.findMany({ where: { caseId, tenantId }, select: { itemType: true, interestAccrualStatus: true } });
    return items.length === 0 || items.some((item) => isInterestClaimType(item.itemType) || item.interestAccrualStatus !== 'NO_INTEREST');
  }

  /// <remarks>Çağrıldığı yerler: TemplateEngineService.downloadArtifact().</remarks>
  private async storedTextsApproved(artifact: { documentType: string; caseId: string; createdAt: Date }, tenantId: string): Promise<boolean> {
    const type = String(artifact.documentType);
    if (type === 'TAKIP_TALEBI') {
      const accrues = await this.prisma.claimItem.count({ where: { caseId: artifact.caseId, tenantId, interestAccrualStatus: 'ACCRUES' } });
      return accrues === 0 || printedUnderApproval(this.prisma, tenantId, ['ISLEMIS_FAIZ'], artifact.createdAt);
    }
    const official = /ODEME_EMRI|ICRA_EMRI|IHBARNAME/.exec(type)?.[0];
    return !official || printedUnderApproval(this.prisma, tenantId, DOCUMENT_TEXT_KEYS.filter((key) => key.startsWith(official)), artifact.createdAt);
  }

  /**
   * Artifact'ı indir
   */
  async downloadArtifact(artifactId: string, tenantId: string): Promise<{ buffer: Buffer; fileName: string; mimeType: string; interestUnverified: boolean } | null> {
    // CLIENT-SEC-H1 (S4): tenant-scoped ownership. artifactId TEK BAŞINA sorgulanmaz; başka tenant'ın
    // artifact'ı findFirst'te eşleşmez → null → 404 (metadata/varlık ifşası yok).
    // F02 P3 (owner kararı 08.11.2026): aktör ↔ artefakt ↔ BAĞLI DOSYA kiracı eşleşmesi bayraktan BAĞIMSIZ zorunlu; eksik ya da
    // uyuşmaz ilişkide dosya okunmaz, içerik / indirme başlığı verilmez → çağıran aynı "Doküman bulunamadı" 404'ünü döner.
    // (Kişi kapsamı ayrı ve bayrağa bağlıdır: TemplateEngineController.downloadArtifact → CaseViewScopeService.isArtifactVisible.)
    const artifact = await (this.prisma as any).documentArtifact.findFirst({
      where: { id: artifactId, ...artifactTenantMatch(tenantId) },
    });
    
    if (!artifact || artifact.status !== 'READY' || !artifact.filePath) {
      return null;
    }
    const interestUnverified = await this.mayCarryUnverifiedInterest(artifact.caseId, tenantId);
    // Metin onayından önce basılmış dosyadaki ihtar ya da işlemiş faiz satırı onaylı sayılmaz
    if (!(await this.storedTextsApproved(artifact, tenantId))) {
      throw new BadRequestException({
        code: 'ESKI_BELGE_METNI_ONAYSIZ',
        message: 'Bu belge, içindeki metnin bugünkü onayından önce üretilmiş; metnin onaylı olup olmadığı bilinmediği için indirilemiyor. Belgeyi dosya sayfasından yeniden alın.',
      });
    }
    
    try {
      const fs = await import('fs/promises');
      const buffer = await fs.readFile(artifact.filePath);
      
      const mimeTypes: Record<string, string> = {
        DOCX: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        PDF: 'application/pdf',
        XML: 'application/xml',
        UDF: 'application/json',
        TXT: 'text/plain',
      };
      
      return {
        buffer,
        fileName: artifact.fileName || `document.${artifact.format.toLowerCase()}`,
        mimeType: mimeTypes[artifact.format] || 'application/octet-stream',
        interestUnverified,
      };
    } catch (err) {
      this.logger.error(`[DocumentGeneration] Failed to read artifact file: ${artifact.filePath}`, err);
      return null;
    }
  }
}

/**
 * F02 P3 (owner kararı 08.11.2026) — aktör ↔ DocumentArtifact ↔ bağlı dosya KİRACI eşleşmesi; dosya görünüm bayrağından BAĞIMSIZ
 * zorunludur (bayrak kapalı eşitliği, uyuşmazlıktaki eski hatalı davranışı korumak için kullanılmaz). Artefakt satırının
 * `tenantId`'si ile `caseId` ayrı alanlardır ve önbellek benzersiz anahtarında kiracı yoktur: başka kiracının dosyasına bağlanmış
 * satır eşleşmez. Kiracı bağlamı yoksa HİÇBİR satır eşleşmez (Prisma `tenantId: undefined` süzgeci sessizce düşürür → fail-open olurdu).
 */
export function artifactTenantMatch(tenantId: string | undefined): Record<string, unknown> {
  if (typeof tenantId !== 'string' || !tenantId) return { AND: [{ id: { in: [] as string[] } }] };
  return { tenantId, case: { tenantId } };
}

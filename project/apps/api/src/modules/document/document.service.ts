import { previousNoticeBlock, servedDayOf } from "../debtor/garnishment-notice-period";
import { showDay } from "../legal-deadline/execution-period";
import { assertCaseOutputAllowed, readPaymentOrderPath, readPaymentOrderPledge, hasPendingInterestDeclaration } from '../template-engine/case-output-boundary';
import { interestDeclarationPendingError, interestUndecidedError, isInterestDemanded, itemDemandsInterest, undecidedInterestLabels } from '../template-engine/interest-rate-gate';
import { formatLawyerTitled, isTemplateEligibleClaimItem, orderLawyersForSignature, NO_ACTIVE_CLAIM_CODE, NO_ACTIVE_CLAIM_MESSAGE, NO_CLAIM_CODE, NO_CLAIM_UYAP_MESSAGE } from '../template-engine/template-case-classification';
import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, Optional } from "@nestjs/common";
import { Currency } from "@prisma/client";
import { PrismaService } from "../../prisma/prisma.service";
import { assertClientFinanceVisible } from "../work-scope-permission/client-finance-scope";
import { assertActiveClaim, assertRemainingDebt, resolveDocumentAmounts } from "./document-amounts";
import { keepAmountsCalculation, readCaseDocumentAmounts, type CaseDocumentAmounts, type InterestCutoff } from "./case-document-amounts";
import { TemplateService, DocumentData, DocumentParty } from "./template.service";
import { addressRows } from "@/common/f03-read-fields";
import { debtorDocumentParty, hasDebtorStreet } from "./document-parties";
import { executionOfficeTitle, fullAddressLine, hasVisibleText as isText, isServableAddress, pickDocumentDebtor, practisingCaseLawyers } from "../template-engine/document-party";
import { findUnwrittenClaim, unwrittenClaimMessage } from "../template-engine/unwritten-dues";
import { amountScope, SALE_ASSET_KINDS, type FeeParts, type SaleAssetKind } from "../template-engine/enforcement-letter-texts";
import { TDocumentDefinitions } from "pdfmake/interfaces";
import { resolveClientAddress } from "../client/client-address-resolver";
import { effectiveClientIdentityNo } from "../client/client-effective-identity";
import { uyapFileNotAvailableError } from "../uyap/uyap-file-gate";
import { protectCaseDocumentClients, type CaseDocumentIdentityAccess } from "../client/client-document-identity";
import { AuditService } from "../audit/audit.service";
import { withPdfPreviewMark } from "../template-engine/approval-preview";
import { assertTextsApproved, readApprovedTexts } from "../template-engine/document-text-approval";
import type { DocumentTextKey } from "../template-engine/document-text-registry";
import { noPendingTextError } from "../template-engine/interest-text-plan";
import { DEFAULT_PAGE_MARGINS, definitionToWord } from "./definition-to-word";
import { fxClaimLines } from "../template-engine/fx-claim-output";
import { getTemplatePdfFonts, TEMPLATE_PDF_FONT } from "../template-engine/template-pdf-fonts";
import { CalculationRecordService } from "../interest-engine/calculation-record/calculation-record.service";
import { withPrintableText } from "../template-engine/structured-output";
import { TemplateEngineService } from "../template-engine/template-engine.service";
import { assertPaymentOrderMatchesRequest } from "../template-engine/payment-order-parity";
import { CaseBalanceService } from "../interest-engine/orchestration/case-balance.service";
import { RateProviderService } from "../interest-engine/rates/rate-provider.service";

/** Faizi hesaplanamayan dosyada `interest` ve `total` null döner, neden yazılır (0 değildir). */
export type PreparedDocumentData = Omit<DocumentData, "amounts"> & {
  amounts: { currency: string; principal: number; interest: number | null; expenses: number; total: number | null; interestUntil: string; interestUnavailableReason?: string; fxLines?: string[]; scope?: string; feeParts?: FeeParts };
};

/** Belge türleri. `interestCutoff`: faiz ve toplamın hesaplandığı gün (bkz. InterestCutoff). */
const DOCUMENT_TYPES = [
  { code: "PAYMENT_ORDER", name: "Ödeme Emri", description: "İcra takibi ödeme emri", interestCutoff: "TAKIP_GUNU" },
  { code: "SEIZURE_BANK", name: "Banka Haciz Müzekkeresi", description: "Banka hesaplarına haciz", interestCutoff: "BELGE_GUNU" },
  { code: "SEIZURE_VEHICLE", name: "Araç Haciz Müzekkeresi", description: "Araç üzerine haciz", interestCutoff: "BELGE_GUNU" },
  { code: "SEIZURE_PROPERTY", name: "Taşınmaz Haciz Müzekkeresi", description: "Taşınmaz üzerine haciz", interestCutoff: "BELGE_GUNU" },
  { code: "SEIZURE_SALARY", name: "Maaş Haczi Müzekkeresi", description: "Maaş haczi", interestCutoff: "BELGE_GUNU" },
  { code: "SALE_REQUEST", name: "Satış Talebi", description: "Hacizli mal satış talebi", interestCutoff: "BELGE_GUNU" },
  { code: "IHBARNAME_89_1", name: "89/1 Haciz İhbarnamesi", description: "Birinci haciz ihbarnamesi (İİK m. 89/1)", interestCutoff: "BELGE_GUNU" },
  { code: "IHBARNAME_89_2", name: "89/2 Haciz İhbarnamesi", description: "İkinci haciz ihbarnamesi (İİK m. 89/3)", interestCutoff: "BELGE_GUNU" },
  { code: "IHBARNAME_89_3", name: "89/3 Haciz İhbarnamesi", description: "Üçüncü haciz ihbarnamesi (İİK m. 89/3)", interestCutoff: "BELGE_GUNU" },
  { code: "ALACAK_HACZI_TALEBI", name: "Alacak Haczi Talebi", description: "Dosya haczi / alacak haczi talebi", interestCutoff: "BELGE_GUNU" },
  { code: "UYAP_XML", name: "UYAP XML", description: "Şu an verilmiyor; seçince nedeni yazılır", interestCutoff: "TAKIP_GUNU" },
] as const satisfies ReadonlyArray<{ code: string; name: string; description: string; interestCutoff: InterestCutoff }>;

/** Basılacak tutarlar bilindikten sonra, kayıt bırakılmadan önce çalışan denetim. */
type DocumentGate = (amounts: CaseDocumentAmounts, parties: LetterParties) => void | Promise<void>;

/** Belgenin yazacağı taraflar; adresler kapıda denetlenir. */
interface LetterParties { creditors: DocumentParty[]; debtor: DocumentParty; lawyers: DocumentParty[]; debtorLawyer?: DocumentParty; executionOffice?: string }

/** Tek borçluya ilişkin belgenin hangi borçlu için istendiği. */
export interface DocumentTarget {
  caseDebtorId?: string; thirdPartyId?: string;
  /** Kayıtlı borçlu vekilinin adresi; programda kayıt yeri yoktur, 89 ihbarnamesi istenirken bildirilir. */
  debtorLawyerAddress?: string;
}

/** Haciz, satış ve 89 belgeleri: adresteki adı ve inen dosyanın adı. PDF, Word ve taslak aynı listeden üretilir. */
export const LETTER_FILES = {
  "seizure-notice": "haciz-muzekkeresi",
  "sale-request": "satis-talebi",
  "ihbarname-89-1": "89-1-ihbarname",
  "ihbarname-89-2": "89-2-ihbarname",
  "ihbarname-89-3": "89-3-ihbarname",
  "alacak-haczi-talebi": "alacak-haczi-talebi",
} as const;
export type LetterName = keyof typeof LETTER_FILES;
export type LetterFormat = "pdf" | "docx";

/** Haciz müzekkeresinin hedefine göre onaylı olması gereken metin. */
const SEIZURE_TEXTS: Readonly<Record<string, DocumentTextKey>> = { BANK: "HACIZ_BANKA", VEHICLE: "HACIZ_ARAC", PROPERTY: "HACIZ_TASINMAZ", SALARY: "MAAS_HACZI" };

type DocumentTypeCode = (typeof DOCUMENT_TYPES)[number]["code"];
const interestCutoffOf = (code: DocumentTypeCode): InterestCutoff => DOCUMENT_TYPES.find((type) => type.code === code)!.interestCutoff;

/** 'GG.AA.YYYY' ya da 'YYYY-AA-GG' yazılmış, takvimde var olan gün; değilse null. */
function noticeDay(value: unknown): string | null {
  const text = typeof value === 'string' ? value.trim() : '';
  const iso = /^\d{1,2}\.\d{1,2}\.\d{4}$/.test(text) ? text.split('.').reverse().map((part) => part.padStart(2, '0')).join('-') : text;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const day = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().startsWith(iso) ? iso : null;
}

/**
 * Önceki ihbarnamenin tarihi girilmeden 89/2 ve 89/3 üretilmez; tarih yeri boş ya da "undefined" basılmaz (owner kararı
 * 27.12.2026, soru 69-A).
 */
/// <remarks>
/// Çağrıldığı yerler:
/// - DocumentService.ihbarname89_2() / ihbarname89_3()
/// </remarks>
function assertPreviousNoticeDates(first: unknown, second?: { value: unknown }): void {
  const firstDay = noticeDay(first);
  const secondDay = second ? noticeDay(second.value) : null;
  const missing = [...(firstDay ? [] : ['89/1']), ...(second && !secondDay ? ['89/2'] : [])];
  const message =
    missing.length > 0
      ? `Önceki ihbarnamenin tarihi (${missing.join(', ')}) girilmediği için belge üretilmedi. İhbarnamenin gönderildiği tarihi kaydedip yeniden deneyin.`
      : firstDay && secondDay && secondDay < firstDay
        ? 'İkinci ihbarnamenin tarihi birinciden önce göründüğü için belge üretilmedi. İhbarname tarihlerini düzeltip yeniden deneyin.'
        : null;
  if (message) throw new BadRequestException({ code: 'IHBARNAME_TARIHI_EKSIK', message, eksikler: missing });
}

/** Üçüncü kişinin adı olmadan ihbarname üretilmez ("Sayın: undefined" basılmasın). */
/// <remarks>
/// Çağrıldığı yerler:
/// - DocumentService.ihbarname89_1() / ihbarname89_2() / ihbarname89_3(), servedNoticeData() (kayıttaki ad)
/// </remarks>
function assertThirdPartyName(details: { name?: unknown } | undefined): void {
  if (!isText(details?.name)) {
    throw new BadRequestException({ code: 'UCUNCU_KISI_ADI_EKSIK', message: 'Üçüncü kişinin adı ya da unvanı yazılmadığı için ihbarname üretilmedi.' });
  }
}

/** Müzekkerenin hedef türleri ve metne basılan zorunlu bilgi. Tapuya yazılan metin ayrı bilgi basmaz. */
const SEIZURE_TARGETS = new Map<string, readonly [field: string, label: string] | null>([
  ["BANK", ["bankName", "banka adı"]], ["VEHICLE", ["plate", "araç plakası"]], ["SALARY", ["employer", "işverenin adı"]], ["PROPERTY", null],
]);

/** Üçüncü kişi kaydının türü; metinde ayrı yazılışı olmayan tür "öteki üçüncü kişiler" sayılır. */
/// <remarks>Çağrıldığı yerler: DocumentService.servedThirdParty().</remarks>
const noticeThirdPartyType = (type: string): "BANKA" | "ISVEREN" | "KIRACI" | "DIGER" => (type === "BANKA" || type === "ISVEREN" || type === "KIRACI" ? type : "DIGER");

/** Üçüncü kişinin adresi, ayrı yazılmış iliyle; yalnız il ya da ilçe adı ve noktalama adres değildir. */
/// <remarks>Çağrıldığı yerler: DocumentService.ihbarname89_1(), servedThirdParty().</remarks>
const noticeAddress = ({ address, city }: { address?: unknown; city?: unknown }): string | undefined =>
  (isServableAddress(address, isText(city) ? [city] : []) ? fullAddressLine({ address, city: isText(city) ? city : undefined }) : undefined);

/** Öteki dosyadaki alacak: yalnız sayı ya da ondalık metin. Kuruşa yuvarlanınca sıfır kalan ya da kuruşu tutulamayacak kadar büyük değer null. */
/// <remarks>Çağrıldığı yerler: assertExternalCaseDetails(), DocumentService.alacakHacziTalebi().</remarks>
function externalClaimAmount(value: unknown): number | null {
  const amount = typeof value === "number" ? value : typeof value === "string" && /^\d+(\.\d+)?$/.test(value.trim()) ? Number(value) : NaN;
  const cents = Math.round(amount * 100);
  return Number.isSafeInteger(cents) && cents > 0 ? amount : null;
}

/** Kime ve neye yazıldığı belli olmayan haciz müzekkeresi üretilmez (yer tutucu ya da boş muhatap basılmasın). */
/// <remarks>
/// Çağrıldığı yerler:
/// - DocumentService.seizureNotice()
/// </remarks>
function assertSeizureTarget(targetType: unknown, details: Record<string, unknown> | null | undefined): void {
  const required = SEIZURE_TARGETS.get(String(targetType));
  if (required === undefined) {
    throw new BadRequestException({ code: "HACIZ_HEDEFI_TANINMIYOR", message: "Haczin neye konulacağı (banka hesabı, araç, taşınmaz, maaş) seçilmediği ya da tanınmadığı için haciz müzekkeresi üretilmedi." });
  }
  if (required && !isText(details?.[required[0]])) {
    throw new BadRequestException({ code: "HACIZ_HEDEFI_EKSIK", message: `Haciz müzekkeresi için gereken bilgi (${required[1]}) yazılmadığı için belge üretilmedi.` });
  }
}

/** Haciz konulacak dış dosyanın bilgisi eksikse talep üretilmez (boş ya da "undefined" satır basılmasın). */
/// <remarks>
/// Çağrıldığı yerler:
/// - DocumentService.alacakHacziTalebi()
/// </remarks>
function assertExternalCaseDetails(details: { externalOffice?: unknown; externalCaseNo?: unknown; counterpartyName?: unknown; claimAmount?: unknown } | undefined): void {
  const missing = [
    ...([["icra dairesi", details?.externalOffice], ["dosya numarası", details?.externalCaseNo], ["karşı tarafın adı", details?.counterpartyName]] as const)
      .filter(([, value]) => !isText(value)).map(([label]) => label),
    ...(externalClaimAmount(details?.claimAmount) !== null ? [] : ["alacak tutarı"]),
  ];
  if (missing.length > 0) {
    throw new BadRequestException({ code: "DIS_DOSYA_BILGISI_EKSIK", message: `Dış dosyanın bilgisi (${missing.join(", ")}) eksik olduğu için alacak haczi talebi üretilmedi.`, eksikler: missing });
  }
}

/** Dış dosyanın para birimi serbest metin saklanır; tanınmayan kod tahmin edilmez. Verilmezse TL. */
/// <remarks>
/// Çağrıldığı yerler:
/// - DocumentService.alacakHacziTalebi()
/// </remarks>
function externalClaimCurrency(value: unknown): Currency {
  const code = String(value ?? '').trim().toUpperCase() || Currency.TRY;
  if (!Object.prototype.hasOwnProperty.call(Currency, code)) {
    throw new BadRequestException({ code: 'DIS_DOSYA_PARA_BIRIMI_GECERSIZ', message: 'Dış dosyadaki alacağın para birimi tanınmadığı için belge üretilmedi.' });
  }
  return code as Currency;
}

const DEBTOR_LAWYER = "borçlu vekili";

/** Belgenin yazmak zorunda olduğu taraf bilgisi; biri eksikse boş yer bırakılmaz, belge durur. */
/// <remarks>Çağrıldığı yerler: DocumentService'in 89/1-2-3, taşınmaz haczi ve alacak haczi kapıları.</remarks>
function assertAddresses(rows: ReadonlyArray<readonly [role: string, party: DocumentParty]>, document: string): void {
  const without = rows.filter(([, { address }]) => !isText(address));
  const missing = without.map(([role, { name }]) => `${role} (${name})`);
  if (missing.length > 0) {
    // Borçlu vekilinin adresi kayda değil, belge istenirken yazılır
    const steps = [
      ...(without.some(([role]) => role !== DEBTOR_LAWYER) ? ['Adresi sokak ve numarayla, köy ya da mahalle adını "köyü" ya da "mahallesi" sözüyle birlikte kaydedip yeniden deneyin.'] : []),
      ...(without.some(([role]) => role === DEBTOR_LAWYER) ? ['Borçlu vekilinin adresini "89 İhbarname" sekmesindeki "Borçlu vekilinin adresi" alanına yazın.'] : []),
    ];
    throw new BadRequestException({ code: "TARAF_ADRESI_EKSIK", message: `${document} üretilmedi: belgede yazılması zorunlu adres yok: ${missing.join(", ")}. ${steps.join(" ")}`, eksikler: missing });
  }
}

/** 89 ihbarnamesi üçüncü kişinin, alacaklının, borçlunun ve vekillerinin adresini yazar (Yönetmelik m. 42/2, 43, 44). */
/// <remarks>Çağrıldığı yerler: DocumentService.ihbarname89_1(), ihbarname89_2(), ihbarname89_3().</remarks>
function assertNoticeParties({ creditors, debtor, lawyers, debtorLawyer }: LetterParties, thirdParty: DocumentParty): void {
  assertAddresses([
    ["üçüncü kişi", thirdParty], ...creditors.map((party) => ["alacaklı", party] as const), ...lawyers.map((party) => ["alacaklı vekili", party] as const),
    ["borçlu", debtor], ...(debtorLawyer ? [[DEBTOR_LAWYER, debtorLawyer] as const] : []),
  ], "Haciz ihbarnamesi");
}

@Injectable()
export class DocumentService {
  private readonly logger = new Logger(DocumentService.name);

  constructor(
    private prisma: PrismaService,
    private templateService: TemplateService,
    @Optional() private readonly auditService: AuditService = new AuditService(prisma),
    @Optional() private readonly caseBalance?: CaseBalanceService,
    @Optional() private readonly rateProvider?: RateProviderService,
    // Soru 23-A: takip talebi / UYAP farkı kapısı; servis yoksa UYAP XML verilmez (fail-closed)
    @Optional() private readonly templateEngine?: TemplateEngineService,
    @Optional() private readonly calculationRecords?: CalculationRecordService,
  ) {}

  // Dosya verilerini hazırla
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DocumentController.getPreviewData() → GET /documents/case/:caseId/preview-data (belge veri önizleme)
  /// - DocumentController.getAvailableTemplates() → GET /documents/case/:caseId/available-templates (şablon önerisi)
  /// - DocumentService.printableDocumentData() → tutar basan bütün belgeler
  /// </remarks>
  // Y-60 (16-A): `identityAccess` yalnız alacaklı numarasını basan belgede verilir; verilmezse numara maskeli kalır.
  // `printed`: üretilecek belge; faiz ya da toplam bilinemiyorsa durulur. Verilmezse (önizleme) takip talebinin tutarları döner.
  // `gate`: belgenin kalan ret nedenleri; reddedilen istek hesap kaydı da kimlik erişim izi de bırakmasın diye ikisinden ÖNCE çalışır.
  async prepareDocumentData(caseId: string, tenantId?: string, identityAccess?: CaseDocumentIdentityAccess, printed?: DocumentTypeCode, actorUserId?: string, caseDebtorId?: string, preview = false, gate?: DocumentGate, target?: DocumentTarget): Promise<PreparedDocumentData> {
    // CLIENT-SEC-H2B: fail-closed (CLIENT-SEC-H1 S2 / template-engine.service.ts::getCaseData'nın
    // aynı deseni). Opsiyonel-tenantId fail-open fallback KALDIRILDI; tüm production çağıranlar
    // zaten zorunlu tenantId geçiriyor (doğrulandı) — bu yalnız gelecekteki bir çağıran unutursa
    // sessiz cross-tenant sızıntıyı engeller.
    if (!tenantId) {
      throw new ForbiddenException('Tenant context required');
    }
    const where = { id: caseId, tenantId };
    const caseData = await this.prisma.case.findFirst({
      where,
      include: {
        client: {
          include: {
            // I07: resmi çıktı yapısal ClientAddress'i (varsa) OKUR; yazım yolu DEĞİŞMEDİ.
            // I01/I03 ile AYNI sözleşme: yalnız isCurrent=true, isPrimary desc sıralı.
            addresses: {
              where: { isCurrent: true },
              orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
            },
          },
        },
        // Ödeme emri dosyanın bütün alacaklılarını yazar
        caseClients: {
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          include: { client: { include: { addresses: { where: { isCurrent: true }, orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }] } } } },
        },
        debtors: {
          where: { lifecycleStatus: 'ACTIVE' },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          include: { debtor: { include: { debtorAddresses: addressRows(true) } }, selectedAddress: addressRows(true) },
        },
        lawyers: { include: { lawyer: true }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
        formType: true,
        takipTuru: { select: { code: true } },
        collections: true,
        executionOffice: true, // İcra dairesi bilgilerini dahil et
        dues: true, // Alacak kalemlerini dahil et
      },
    });

    if (!caseData) {
      throw new NotFoundException("Dosya bulunamadı");
    }

    // Soru 61-A: kalan borç tahsilattan hesaplanır; izin hesaptan ÖNCE aranır ki ret, tahsilat olsun olmasın aynı kalsın.
    if (printed && interestCutoffOf(printed) === "BELGE_GUNU") {
      await assertClientFinanceVisible(this.prisma, tenantId, actorUserId, { cases: { id: caseId } });
    }

    if (caseData.debtors.length === 0) {
      throw new BadRequestException("Operasyonel çıktı için aktif borçlu bulunmuyor");
    }
    // Ödeme emri bütün borçluları yazar; öteki belgeler tek borçluya ilişkindir. Önizleme borçlu seçimi istemez
    const caseDebtor = !printed || printed === "PAYMENT_ORDER" ? caseData.debtors[0] : pickDocumentDebtor(caseData.debtors, caseDebtorId);
    // Stajyer ve pasif avukat ne taraf listesine ne imza yerine yazılır; uygun avukat yoksa imza yerinde ad basılmaz
    const signingLawyers = orderLawyersForSignature(practisingCaseLawyers(caseData.lawyers));
    const lawyer = signingLawyers[0]?.lawyer;
    const claimItems = await this.prisma.claimItem.findMany({ where: { caseId, tenantId } });
    if (printed) await this.assertClaimsPrintable(tenantId, caseData, claimItems);
    const amounts = await readCaseDocumentAmounts(
      { prisma: this.prisma, rates: this.rateProvider, caseBalance: this.caseBalance },
      tenantId,
      { ...caseData, claimItems },
      printed ? interestCutoffOf(printed) : "TAKIP_GUNU",
      actorUserId ?? identityAccess?.actorUserId,
      printed ? caseDebtor.debtorId : undefined,
    );
    const unwrittenClaim = findUnwrittenClaim(caseData.dues ?? [], claimItems, caseData);
    // Üretilmeyecek belge kimlik erişim izi de bırakmasın diye alacaklı numarasından ÖNCE durulur
    if (printed && amounts.stop) throw amounts.stop.error;
    if (printed && interestCutoffOf(printed) === "BELGE_GUNU") assertRemainingDebt(amounts);
    const linked = (caseData.caseClients ?? []).flatMap(({ client }) => (client ? [client] : []));
    const creditorRows = linked.length > 0 ? linked : caseData.client ? [caseData.client] : [];
    const creditorNames = creditorRows.map((client) => {
      const { line, street, district, city } = resolveClientAddress(client);
      return { name: client.name || client.displayName || "Alacaklı", address: line || undefined, servable: isServableAddress(street, [district, city]) };
    });
    const executionOffice = (caseData.executionOffice?.name && executionOfficeTitle(caseData.executionOffice)) || (caseData.metadata as any)?.executionOffice as string;
    const debtor = debtorDocumentParty(caseDebtor);
    const debtorLawyerName = isText(caseDebtor.debtorLawyerName) ? caseDebtor.debtorLawyerName.trim() : undefined;
    const parties: LetterParties = {
      // Yalnız il ya da ilçe tebliğe yarar adres değildir: kapı onu eksik sayar
      creditors: creditorNames.length > 0 ? creditorNames.map(({ name, address, servable }) => ({ name, address: servable ? address : undefined })) : [{ name: "Alacaklı" }],
      debtor: hasDebtorStreet(caseDebtor) ? debtor : { ...debtor, address: undefined }, executionOffice,
      lawyers: signingLawyers.flatMap(({ lawyer: row }) => (row ? [{ name: formatLawyerTitled(`${row.name} ${row.surname}`, " "), address: isServableAddress(row.address, [row.district, row.city]) ? fullAddressLine(row) : undefined }] : [])),
      ...(debtorLawyerName ? { debtorLawyer: { name: formatLawyerTitled(debtorLawyerName, " "), address: isServableAddress(target?.debtorLawyerAddress) ? target.debtorLawyerAddress.trim() : undefined } } : {}),
    };
    await gate?.(amounts, parties);
    if (printed && !preview) { // taslak belge değildir: hesap kaydı bırakmaz
      await keepAmountsCalculation({ prisma: this.prisma, records: this.calculationRecords }, { tenantId, caseId, amac: printed === "PAYMENT_ORDER" ? "ODEME_EMRI" : printed, actorUserId: actorUserId ?? identityAccess?.actorUserId ?? undefined }, amounts);
    }

    const { clients: creditorClients, notice: identityNotice } = await protectCaseDocumentClients(
      this.prisma, this.auditService, tenantId, caseId, creditorRows,
      (client) => [effectiveClientIdentityNo(client)], identityAccess,
    );

    // K-EK-20: birleşik kimlik etkin türden; şirkete dönmüş kayıtta eski TCKN basılmaz. Adres ortak resolveClientAddress() ile: yapısal
    // ClientAddress satırı (isCurrent, isPrimary önce) kazanır, yoksa eski düz kolona açıkça düşer (I07; §49.6 D05 Stage 1).
    const creditors: DocumentParty[] = creditorNames.map(({ name, address }, index) => ({
      name, identityNo: effectiveClientIdentityNo(creditorClients[index]) || undefined, address,
    }));
    if (creditors.length === 0) creditors.push({ name: "Alacaklı" });

    return {
      fileNumber: caseData.fileNumber,
      executionFileNumber: caseData.executionFileNumber || undefined,
      executionOffice,
      // İcra Dairesi Detay Bilgileri
      executionOfficeDetails: caseData.executionOffice ? {
        name: caseData.executionOffice.name,
        uyapCode: caseData.executionOffice.uyapCode || undefined,
        taxNumber: caseData.executionOffice.taxNumber || undefined,
        bankName: caseData.executionOffice.bankName || undefined,
        branchName: caseData.executionOffice.branchName || undefined,
        iban: caseData.executionOffice.iban || undefined,
      } : undefined,
      // Tek satırlık belgelerde alacaklıların adı yan yana yazılır
      creditor: { ...creditors[0], name: creditors.map(({ name }) => name).join(", ") },
      ...(identityNotice ? { identityNotice } : {}),
      creditors,
      debtor,
      debtors: caseData.debtors.map(debtorDocumentParty),
      lawyer: lawyer
        ? {
            name: `${lawyer.name} ${lawyer.surname}`,
            barNumber: lawyer.barNumber || undefined,
          }
        : undefined,
      ...(printed ? { lawyers: parties.lawyers, debtorLawyer: parties.debtorLawyer } : {}),
      amounts: {
        currency: amounts.currency,
        principal: amounts.principal,
        interest: amounts.interest,
        expenses: amounts.expenses,
        ...(printed && amounts.feeParts ? { feeParts: amounts.feeParts } : {}),
        total: amounts.total,
        interestUntil: amounts.interestUntil,
        ...(printed ? { scope: amountScope(amounts) } : {}),
        ...(amounts.fx ? { fxLines: fxClaimLines(amounts.fx, amounts.currency) } : {}),
        ...(amounts.stop ? { interestUnavailableReason: amounts.stop.reason } : {}),
      },
      ...(unwrittenClaim ? { amountsWarning: unwrittenClaimMessage(unwrittenClaim) } : {}),
      dates: {
        created: caseData.createdAt,
        dueDate: caseData.startDate || undefined,
      },
      formType: caseData.formType?.code,
      notes: caseData.notes || undefined,
    };
  }

  /** Belgeye basılacak alacağın kapısı; kimlik erişim izninden ÖNCE çalışır. Tutar ve faiz `readCaseDocumentAmounts`tan gelir. */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DocumentService.prepareDocumentData() (yalnız tutar basan belge üretilirken)
  /// </remarks>
  private async assertClaimsPrintable(
    tenantId: string,
    caseData: Parameters<typeof resolveDocumentAmounts>[0],
    claimItems: Parameters<typeof resolveDocumentAmounts>[1],
  ): Promise<void> {
    const resolved = resolveDocumentAmounts(caseData, claimItems);
    assertActiveClaim(resolved);
    // Onay bekleyen "faiz işler" beyanı kalemde henüz görünmez: belge o kalemi sessizce faizsiz saymaz
    const eligible = new Set(resolved.eligibleClaimItemIds);
    const withoutDemand = claimItems.filter((item) => eligible.has(item.id) && !itemDemandsInterest({ ...item, type: item.itemType })).map((item) => item.id);
    if (await hasPendingInterestDeclaration(this.prisma, tenantId, withoutDemand)) throw interestDeclarationPendingError();
  }

  /**
   * Belge üretirken okunan dosya verisi. Faiz hesaplanamadıysa toplam da bilinmez: belge üretilmez (owner 25.12.2026).
   *
   * <remarks>Çağrıldığı yerler: ödeme emri, haciz müzekkeresi, satış talebi, UYAP XML, 89/1-2-3, alacak haczi talebi.</remarks>
   */
  private async printableDocumentData(
    code: DocumentTypeCode, caseId: string, tenantId?: string, identityAccess?: CaseDocumentIdentityAccess, actorUserId?: string, target?: DocumentTarget, preview = false, gate?: DocumentGate,
  ): Promise<DocumentData> {
    const caseDebtorId = await this.documentDebtorId(caseId, tenantId, target);
    return (await this.prepareDocumentData(caseId, tenantId, identityAccess, code, actorUserId, caseDebtorId, preview, gate, target)) as DocumentData;
  }

  /** Belgenin borçlusu: kayıtlı üçüncü kişi verilmişse onun bağlı olduğu borçlu, yoksa istekte seçilen borçlu. */
  /// <remarks>Çağrıldığı yerler: DocumentService.printableDocumentData().</remarks>
  private async documentDebtorId(caseId: string, tenantId?: string, target?: DocumentTarget): Promise<string | undefined> {
    if (isText(target?.thirdPartyId) && tenantId) {
      const row = await this.prisma.thirdParty.findFirst({ where: { id: target.thirdPartyId, tenantId, caseDebtor: { caseId } }, select: { caseDebtorId: true } });
      if (!row) throw new BadRequestException({ code: "UCUNCU_KISI_KAYDI_GEREKLI", message: "Seçilen üçüncü kişi bu dosyada kayıtlı değil; belge üretilmedi." });
      return row.caseDebtorId;
    }
    return isText(target?.caseDebtorId) ? target.caseDebtorId : undefined;
  }

  // Ödeme emri PDF oluştur
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DocumentController.getPaymentOrder() → GET /documents/case/:caseId/payment-order (ödeme emri PDF)
  /// </remarks>
  async generatePaymentOrder(caseId: string, tenantId?: string, actorUserId?: string): Promise<Buffer> {
    await assertCaseOutputAllowed(this.prisma, caseId, tenantId);
    // Takip talebindeki faiz isteği aynı kaynaktan yazılır; yazılamıyorsa ödeme emri kimlik okunmadan durur
    if (!this.templateEngine) throw new BadRequestException("Takip talebindeki faiz isteği okunamadı; ödeme emri üretilmedi.");
    const path = await readPaymentOrderPath(this.prisma, caseId, tenantId);
    if (!path) throw new NotFoundException("Dosya bulunamadı");
    const pledge = await readPaymentOrderPledge(this.prisma, caseId, tenantId);
    const request = await this.templateEngine.paymentOrderDemandOf(caseId, tenantId, actorUserId);
    const data = await this.printableDocumentData("PAYMENT_ORDER", caseId, tenantId, { actorUserId, document: 'ODEME_EMRI', format: 'PDF' }, undefined, undefined, false,
      (amounts) => assertPaymentOrderMatchesRequest(request.amounts, amounts)); // soru 12-A
    const docDefinition = this.templateService.getPaymentOrderTemplate(data, path, request.demand, pledge?.lines, request.heirs);
    return this.generatePdf(docDefinition);
  }

  /**
   * Haciz, satış ve 89 belgelerinin üreticisi. Word ve taslak ayrı kural taşımaz: tanım, kapılar ve metin PDF'inkidir. Taslakta yalnız
   * metin onayı aranmaz; her sayfa taslak ibaresi taşır ve hesap kaydı oluşmaz.
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DocumentController: POST /documents/case/:caseId/{seizure-notice, sale-request, ihbarname-89-1/2/3, alacak-haczi-talebi} (PDF)
  /// - DocumentController.getLetterWord() → .../word; DocumentController.getLetterDraft() → .../taslak
  /// </remarks>
  async generateLetter(name: LetterName, caseId: string, body: any, tenantId?: string, actorUserId?: string, { format = "pdf", preview = false }: { format?: LetterFormat; preview?: boolean } = {}): Promise<Buffer> {
    const definition = await this.letterDefinition(name, caseId, body ?? {}, preview, tenantId, actorUserId);
    if (format === "docx") return definitionToWord(definition, preview);
    return this.generatePdf(preview ? withPdfPreviewMark(definition) : definition);
  }

  private letterDefinition(name: LetterName, caseId: string, body: any, preview: boolean, tenantId?: string, actorUserId?: string): Promise<TDocumentDefinitions> {
    switch (name) {
      case "seizure-notice": return this.seizureNotice(caseId, body, preview, tenantId, actorUserId);
      case "sale-request": return this.saleRequest(caseId, body, preview, tenantId, actorUserId);
      case "ihbarname-89-1": return this.ihbarname89_1(caseId, body, preview, tenantId, actorUserId);
      case "ihbarname-89-2": return this.ihbarname89_2(caseId, body, preview, tenantId, actorUserId);
      case "ihbarname-89-3": return this.ihbarname89_3(caseId, body, preview, tenantId, actorUserId);
      case "alacak-haczi-talebi": return this.alacakHacziTalebi(caseId, body, preview, tenantId, actorUserId);
    }
  }

  /** Metin onaysızsa kesin belge durur; taslak ise yalnız onay beklerken verilir (S5-A, S44-A). Yetki reddi bundan önce gelir. */
  /// <remarks>Çağrıldığı yerler: DocumentService'in haciz, satış, 89 ve alacak haczi tanımları.</remarks>
  private async assertLetterText(key: DocumentTextKey, preview: boolean, tenantId?: string): Promise<void> {
    if (!preview) return assertTextsApproved(this.prisma, tenantId, [key]);
    if (tenantId && (await readApprovedTexts(this.prisma, tenantId)).has(key)) throw noPendingTextError();
  }

  // Haciz müzekkeresi
  /// <remarks>Çağrıldığı yerler: DocumentService.letterDefinition().</remarks>
  private async seizureNotice(caseId: string, body: { targetType: string; targetDetails: any } & DocumentTarget, preview: boolean, tenantId?: string, actorUserId?: string): Promise<TDocumentDefinitions> {
    const { targetType, targetDetails } = body;
    assertSeizureTarget(targetType, targetDetails);
    // Bütün haciz müzekkerelerinin kesim günü aynıdır; hedef türü (banka, araç, taşınmaz, maaş) tutarı değiştirmez
    const data = await this.printableDocumentData("SEIZURE_BANK", caseId, tenantId, undefined, actorUserId, body, preview, async (_amounts, { creditors }) => {
      await this.assertLetterText(SEIZURE_TEXTS[targetType], preview, tenantId);
      // Tapuya alacaklının tebliğe yarar adresi de bildirilir (İİK m. 91/1)
      if (targetType === "PROPERTY") assertAddresses(creditors.map((party) => ["alacaklı", party] as const), "Taşınmaz haczi müzekkeresi");
    });
    return this.templateService.getSeizureNoticeTemplate(data, targetType, targetDetails ?? {});
  }

  // Satış talebi
  /// <remarks>Çağrıldığı yerler: DocumentService.letterDefinition().</remarks>
  private async saleRequest(caseId: string, body: { assetDetails: { items: string[]; assetKind: SaleAssetKind; expensesPaid?: boolean } } & DocumentTarget, preview: boolean, tenantId?: string, actorUserId?: string): Promise<TDocumentDefinitions> {
    const { assetDetails } = body;
    // Belgeye yalnız `items` satırları, malın türü ve gider bildirimi yazılır; başka alanda gelen bilgi sessizce düşmesin
    if (!Array.isArray(assetDetails?.items) || assetDetails.items.length === 0 || !assetDetails.items.every(isText)) {
      throw new BadRequestException({ code: "SATILACAK_MAL_EKSIK", message: "Satışı istenen hacizli mal yazılmadığı için satış talebi üretilmedi." });
    }
    // Araçta muhafaza, kıymet takdiri ve satış birlikte istenir (İİK m. 106): tür tahmin edilmez
    if (!SALE_ASSET_KINDS.includes(assetDetails.assetKind)) {
      throw new BadRequestException({ code: "MAL_TURU_EKSIK", message: "Satışı istenen malın araç olup olmadığı seçilmediği için satış talebi üretilmedi. Araç için ayrı satış talebi hazırlayın." });
    }
    const data = await this.printableDocumentData("SALE_REQUEST", caseId, tenantId, undefined, actorUserId, body, preview, () => this.assertLetterText("SATIS_TALEBI", preview, tenantId));
    return this.templateService.getSaleRequestTemplate(data, assetDetails);
  }

  /** Belge tanımından gerçek PDF: takip talebiyle aynı gömülü yazı tipi (Türkçe harfler ve ₺ işareti sayfaya basılır). */
  /// <remarks>
  /// Çağrıldığı yerler: ödeme emri, haciz müzekkeresi, satış talebi, 89/1-2-3 ve alacak haczi talebi üreticileri.
  /// </remarks>
  private async generatePdf(definition: TDocumentDefinitions): Promise<Buffer> {
    const docDefinition = withPrintableText(definition); // kayıttan ve istekten gelen görünmeyen karakter sayfada bozuk imge olur
    const pdfmake = await import("pdfmake");
    const PdfPrinter = (pdfmake as any).default || pdfmake;
    const document = new PdfPrinter(getTemplatePdfFonts()).createPdfKitDocument({
      pageSize: "A4", pageMargins: DEFAULT_PAGE_MARGINS, ...docDefinition, defaultStyle: { ...docDefinition.defaultStyle, font: TEMPLATE_PDF_FONT },
    });
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      document.on("data", (chunk: Buffer) => chunks.push(chunk));
      document.on("end", () => resolve(Buffer.concat(chunks)));
      document.on("error", reject);
      document.end();
    });
  }

  /** Eski UYAP XML ucu: dosyanın kendi engelini, engel yoksa genel nedeni söyler; dosya vermez (bkz. uyap/uyap-file-gate.ts). */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DocumentController.getUyapXml() → GET /documents/case/:caseId/uyap-xml (her zaman nedenle durur)
  /// </remarks>
  async generateUyapXml(caseId: string, tenantId?: string, _actorUserId?: string): Promise<string> {
    await assertCaseOutputAllowed(this.prisma, caseId, tenantId);
    await this.assertNoInterestDemanded(caseId, tenantId);
    throw uyapFileNotAvailableError();
  }

  /**
   * S19: takip talebi asıl alacağa faizi türü, oranı ve başlangıç günüyle ister; bu eski XML yalnız bir faiz TUTARI yazar.
   * Asıl alacak içeren dosyada fark kaçınılmazdır, çıktı verilmez. Talimat tercihi (26.12.2026), kesin onay ayrıca alınacak.
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DocumentService.generateUyapXml()
  /// </remarks>
  private async assertNoInterestDemanded(caseId: string, tenantId?: string): Promise<void> {
    if (!tenantId) throw new BadRequestException("tenantId is required for case document access");
    const row = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
      select: { principalAmount: true, claimItems: { select: { id: true, itemType: true, status: true, isVirtual: true, interestAccrualStatus: true, interestType: true, interestTypeCode: true } }, dues: { select: { type: true, interestType: true, interestTypeCode: true, accruesInterest: true, interestRate: true, interestStartDate: true } } },
    });
    if (!row) throw new NotFoundException("Dosya bulunamadı");
    const items = (row.claimItems ?? []).filter(isTemplateEligibleClaimItem);
    if (row.claimItems?.length && items.length === 0) throw new BadRequestException({ code: NO_ACTIVE_CLAIM_CODE, message: NO_ACTIVE_CLAIM_MESSAGE });
    const types = [...items.map((item) => item.itemType), ...(row.dues ?? []).map((due) => due.type)];
    if (types.length === 0 && !(Number(row.principalAmount) > 0)) throw new BadRequestException({ code: NO_CLAIM_CODE, message: NO_CLAIM_UYAP_MESSAGE }); // soru 69-A
    const undecided = undecidedInterestLabels(row.claimItems?.length ? items.map((item) => ({ ...item, type: item.itemType })) : (row.dues ?? []));
    // Kalem kaydı olmayan ve yalnız tutarı yazılı eski dosyada faiz isteği kayıttan okunamaz: istenmiş sayılır
    const demanded = types.length === 0 || isInterestDemanded(row.claimItems?.length ? items.map((item) => ({ ...item, type: item.itemType })) : (row.dues ?? []));
    if (demanded) {
      throw new BadRequestException({
        code: 'UYAP_TAKIP_TALEBI_FAIZ_FARKI',
        message: 'Bu çıktı faizin türünü, oranını ve başlangıç gününü yazamıyor; takip talebi ise bunları istiyor. UYAP dosyası oluşturulmadı; avukat takip talebini dosya sayfasından almalıdır.',
      });
    }
    if (await hasPendingInterestDeclaration(this.prisma, tenantId, items.map((item) => item.id))) throw interestDeclarationPendingError();
    if (undecided.length > 0) throw interestUndecidedError(undecided); // soru 69-A
    // Soru 23-A: takip talebiyle fark varken eski UYAP XML de çıkmaz
    if (!this.templateEngine) throw new BadRequestException('Takip talebi ile karşılaştırma yapılamadı; UYAP dosyası oluşturulmadı.');
    await this.templateEngine.assertTakipUyapSettled(caseId, tenantId);
  }

  // 89/1 Haciz İhbarnamesi
  /// <remarks>Çağrıldığı yerler: DocumentService.letterDefinition().</remarks>
  private async ihbarname89_1(
    caseId: string,
    thirdPartyDetails: {
      name: string;
      type: "BANKA" | "ISVEREN" | "KIRACI" | "DIGER";
      identityNo?: string;
      address?: string;
      city?: string;
    } & DocumentTarget,
    preview: boolean,
    tenantId?: string,
    actorUserId?: string,
  ): Promise<TDocumentDefinitions> {
    assertThirdPartyName(thirdPartyDetails);
    const thirdParty = { ...thirdPartyDetails, address: noticeAddress(thirdPartyDetails) };
    const data = await this.printableDocumentData("IHBARNAME_89_1", caseId, tenantId, undefined, actorUserId, thirdPartyDetails, preview, async (_amounts, parties) => {
      await this.assertLetterText("IHBARNAME_89_1", preview, tenantId);
      assertNoticeParties(parties, thirdParty);
    });
    return this.templateService.getIhbarname89_1Template(data, thirdParty);
  }

  // 89/2 Haciz İhbarnamesi
  /// <remarks>Çağrıldığı yerler: DocumentService.letterDefinition().</remarks>
  private async ihbarname89_2(
    caseId: string,
    thirdPartyDetails: {
      name: string;
      type: "BANKA" | "ISVEREN" | "KIRACI" | "DIGER";
      identityNo?: string;
      address?: string;
      firstIhbarnameDate: string;
    } & DocumentTarget,
    preview: boolean,
    tenantId?: string,
    actorUserId?: string,
  ): Promise<TDocumentDefinitions> {
    assertThirdPartyName(thirdPartyDetails);
    assertPreviousNoticeDates(thirdPartyDetails.firstIhbarnameDate);
    const { data, recorded } = await this.servedNoticeData("89_2", caseId, thirdPartyDetails, preview, tenantId, actorUserId);
    return this.templateService.getIhbarname89_2Template(data, recorded);
  }

  // 89/3 Haciz İhbarnamesi
  /// <remarks>Çağrıldığı yerler: DocumentService.letterDefinition().</remarks>
  private async ihbarname89_3(
    caseId: string,
    thirdPartyDetails: {
      name: string;
      type: "BANKA" | "ISVEREN" | "KIRACI" | "DIGER";
      identityNo?: string;
      address?: string;
      firstIhbarnameDate: string;
      secondIhbarnameDate: string;
    } & DocumentTarget,
    preview: boolean,
    tenantId?: string,
    actorUserId?: string,
  ): Promise<TDocumentDefinitions> {
    assertThirdPartyName(thirdPartyDetails);
    assertPreviousNoticeDates(thirdPartyDetails.firstIhbarnameDate, { value: thirdPartyDetails.secondIhbarnameDate });
    const { data, recorded } = await this.servedNoticeData("89_3", caseId, thirdPartyDetails, preview, tenantId, actorUserId);
    return this.templateService.getIhbarname89_3Template(data, recorded);
  }

  /** 89/2 ve 89/3'ün dosya verisi ile üçüncü kişi kaydı; metin onayı, kayıt ve adres kapıları hesap kaydından önce çalışır. */
  /// <remarks>Çağrıldığı yerler: ihbarname89_2(), ihbarname89_3().</remarks>
  private async servedNoticeData(stage: "89_2" | "89_3", caseId: string, target: DocumentTarget, preview: boolean, tenantId?: string, actorUserId?: string) {
    let recorded: Awaited<ReturnType<DocumentService["servedThirdParty"]>> | undefined;
    const data = await this.printableDocumentData(`IHBARNAME_${stage}`, caseId, tenantId, undefined, actorUserId, target, preview, async (_amounts, parties) => {
      await this.assertLetterText(`IHBARNAME_${stage}`, preview, tenantId);
      recorded = await this.servedThirdParty(caseId, target.thirdPartyId, stage, tenantId);
      assertThirdPartyName(recorded);
      assertNoticeParties(parties, recorded);
    });
    return { data, recorded: recorded! };
  }

  /**
   * 89/2 ve 89/3 belgesinin dayandığı üçüncü kişi kaydı: önceki ihbarname tebliğ edilmiş ve süresi dolmuş olmalıdır (İİK m. 89). Muhatap,
   * haczin konusu ve önceki ihbarnamenin tebliğ günü istekten değil kayıttan basılır.
   *
   * <remarks>Çağrıldığı yerler: servedNoticeData().</remarks>
   */
  private async servedThirdParty(caseId: string, thirdPartyId: string | undefined, stage: "89_2" | "89_3", tenantId?: string) {
    const record = tenantId && typeof thirdPartyId === "string" && thirdPartyId
      ? await this.prisma.thirdParty.findFirst({ where: { id: thirdPartyId, tenantId, caseDebtor: { caseId } } })
      : null;
    if (!record) {
      throw new BadRequestException({ code: "UCUNCU_KISI_KAYDI_GEREKLI", message: "Bu ihbarname, borçlunun sayfasında kayıtlı üçüncü kişi için üretilir: önceki ihbarnamenin tebliğ günü oradan okunur." });
    }
    const block = previousNoticeBlock(record, stage);
    if (block) throw new BadRequestException(block);
    const served = (previous: "89_1" | "89_2") => { const day = servedDayOf(record, previous); return day ? showDay(new Date(day)) : ""; }; // eksikse yukarıda durulur
    return {
      name: record.name, identityNo: record.identityNo ?? undefined, address: noticeAddress(record), type: noticeThirdPartyType(record.type),
      firstServedOn: served("89_1"), secondServedOn: served("89_2"),
    };
  }

  // Alacak Haczi Talebi (Dosya Haczi)
  /// <remarks>Çağrıldığı yerler: DocumentService.letterDefinition().</remarks>
  private async alacakHacziTalebi(
    caseId: string,
    externalCaseDetails: {
      externalOffice: string;
      externalCaseNo: string;
      counterpartyName: string;
      claimAmount: number;
      /** Öteki dosyadaki alacağın para birimi; boşsa TRY. */
      claimCurrency?: string;
    } & DocumentTarget,
    preview: boolean,
    tenantId?: string,
    actorUserId?: string,
  ): Promise<TDocumentDefinitions> {
    assertExternalCaseDetails(externalCaseDetails);
    const claimCurrency = externalClaimCurrency(externalCaseDetails?.claimCurrency);
    const data = await this.printableDocumentData("ALACAK_HACZI_TALEBI", caseId, tenantId, undefined, actorUserId, externalCaseDetails, preview, async (_amounts, { executionOffice }) => {
      await this.assertLetterText("ALACAK_HACZI_TALEBI", preview, tenantId);
      if (!isText(executionOffice)) throw new BadRequestException({ code: "ICRA_DAIRESI_EKSIK", message: "Alacak haczi talebi takibin yürüdüğü icra dairesine yazılır; dosyada icra dairesi kayıtlı olmadığı için belge üretilmedi." });
    });
    return this.templateService.getAlacakHacziTalebiTemplate(data, { ...externalCaseDetails, claimAmount: externalClaimAmount(externalCaseDetails.claimAmount)!, claimCurrency });
  }

  // Belge listesi
  async getDocumentTypes() {
    return DOCUMENT_TYPES;
  }
}

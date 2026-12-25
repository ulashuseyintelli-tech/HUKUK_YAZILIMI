import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, Optional } from "@nestjs/common";
import { PrismaService } from "../../prisma/prisma.service";
import { DUE_OVERLAY_CLAIM_ITEM_SELECT, overlayDuesWithCanonicalItems } from "../case/due-canonical-overlay";
import { TemplateService, DocumentData } from "./template.service";
import { TDocumentDefinitions } from "pdfmake/interfaces";
import { resolveClientAddress } from "../client/client-address-resolver";
import { effectiveClientIdentityNo } from "../client/client-effective-identity";
import { protectCaseDocumentClients, xmlCommentText, type CaseDocumentIdentityAccess } from "../client/client-document-identity";
import { AuditService } from "../audit/audit.service";
import { turkeyToday } from "../../common/turkey-calendar";
import { CaseBalanceService } from "../interest-engine/orchestration/case-balance.service";
import { INTEREST_RATE_UNAVAILABLE_CODE } from "../interest-engine/rates/interest-rate-unavailable";
import { readCaseInterest } from "../report/report-interest";

/** Faizi hesaplanamayan dosyada `interest` ve `total` null döner, neden yazılır (0 değildir). */
export type PreparedDocumentData = Omit<DocumentData, "amounts"> & {
  amounts: { principal: number; interest: number | null; expenses: number; total: number | null; interestUnavailableReason?: string };
};

const round2 = (n: number): number => Math.round(n * 100) / 100;

@Injectable()
export class DocumentService {
  private readonly logger = new Logger(DocumentService.name);
  private printer: any;

  constructor(
    private prisma: PrismaService,
    private templateService: TemplateService,
    @Optional() private readonly auditService: AuditService = new AuditService(prisma),
    @Optional() private readonly caseBalance?: CaseBalanceService,
  ) {
    // pdfmake için basit bir yaklaşım kullanacağız
  }

  // Dosya verilerini hazırla
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DocumentController.getPreviewData() → GET /documents/case/:caseId/preview-data (belge veri önizleme)
  /// - DocumentController.getAvailableTemplates() → GET /documents/case/:caseId/available-templates (şablon önerisi)
  /// - DocumentService.printableDocumentData() → tutar basan bütün belgeler
  /// </remarks>
  // Y-60 (16-A): `identityAccess` yalnız alacaklı numarasını basan belgede verilir; verilmezse numara maskeli kalır.
  async prepareDocumentData(caseId: string, tenantId?: string, identityAccess?: CaseDocumentIdentityAccess, requireTotal = false): Promise<PreparedDocumentData> {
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
        debtors: {
          where: { lifecycleStatus: 'ACTIVE' },
          include: { debtor: true },
        },
        lawyers: { include: { lawyer: true } },
        formType: true,
        collections: true,
        executionOffice: true, // İcra dairesi bilgilerini dahil et
        dues: true, // Alacak kalemlerini dahil et
      },
    });

    if (!caseData) {
      throw new NotFoundException("Dosya bulunamadı");
    }

    const debtor = caseData.debtors[0]?.debtor;
    if (!debtor) {
      throw new BadRequestException("Operasyonel çıktı için aktif borçlu bulunmuyor");
    }
    const lawyer = caseData.lawyers[0]?.lawyer;
    // Alacak kalemlerinden toplam hesapla — onaylı değer bağlı kanonik kalemden okunur (owner 19.11.2026): Due'daki eski
    // tutar yerine kalemin onaylı tutarı; bağlı kalemi iptal / feragat edilmiş Due toplanmaz. Tür sınıfları DEĞİŞMEDİ.
    const dues = overlayDuesWithCanonicalItems(
      caseData.dues ?? [],
      await this.prisma.claimItem.findMany({ where: { caseId, tenantId }, select: DUE_OVERLAY_CLAIM_ITEM_SELECT }),
      { caseId },
    ).dues;
    // Asıl alacak Due'ları VAR ama hepsinin kalemi iptal / feragat edilmişse dosyadaki eski tutara DÜŞÜLMEZ (0'dır).
    const principalDues = dues.filter(d => d.type === 'PRINCIPAL');
    const allPrincipalDuesClosed = principalDues.length === 0 && (caseData.dues ?? []).some(d => d.type === 'PRINCIPAL');
    const principal = principalDues.reduce((sum, d) => sum + Number(d.amount), 0)
      || (allPrincipalDuesClosed ? 0 : Number(caseData.principalAmount || 0));

    const recordedInterest = dues
      .filter(d => d.type === 'INTEREST')
      .reduce((sum, d) => sum + Number(d.amount), 0) || 0;

    const expenses = dues
      .filter(d => d.type === 'EXPENSE' || d.type === 'OTHER' || d.type === 'YARGILAMA_GIDERI')
      .reduce((sum, d) => sum + Number(d.amount), 0) || 0;

    // Kayıtlı faiz tutarı yoksa işlemiş faiz bugünkü dosya bakiyesinden gelir; `Case.interestRate` kullanılmaz
    const accrued = recordedInterest || principal <= 0
      ? { available: true as const, total: recordedInterest }
      : await readCaseInterest(this.caseBalance, tenantId, caseId, caseData.currency || 'TRY', turkeyToday());
    // Üretilmeyecek belge kimlik erişim izi de bırakmasın diye alacaklı numarasından ÖNCE durulur
    if (requireTotal && !accrued.available) {
      throw new BadRequestException({
        code: INTEREST_RATE_UNAVAILABLE_CODE, reason: 'CASE_INTEREST_UNAVAILABLE', message: `Belge üretilmedi: ${accrued.reason}`,
      });
    }

    const { clients: [creditorClient], notice: identityNotice } = await protectCaseDocumentClients(
      this.prisma, this.auditService, tenantId, caseId, caseData.client ? [caseData.client] : [], identityAccess,
    );

    return {
      fileNumber: caseData.fileNumber,
      executionOffice: caseData.executionOffice?.name || (caseData.metadata as any)?.executionOffice as string,
      // İcra Dairesi Detay Bilgileri
      executionOfficeDetails: caseData.executionOffice ? {
        name: caseData.executionOffice.name,
        uyapCode: caseData.executionOffice.uyapCode || undefined,
        taxNumber: caseData.executionOffice.taxNumber || undefined,
        bankName: caseData.executionOffice.bankName || undefined,
        branchName: caseData.executionOffice.branchName || undefined,
        iban: caseData.executionOffice.iban || undefined,
      } : undefined,
      creditor: {
        name: caseData.client?.name || "Alacaklı",
        // K-EK-20: birleşik kimlik etkin türden; şirkete dönmüş kayıtta eski TCKN basılmaz.
        identityNo: (creditorClient && effectiveClientIdentityNo(creditorClient)) || undefined,
        // CLIENT-DOCUMENT-ADDRESS-OUTPUT-DEFECT-R01 (kök neden düzeltmesi) →
        // CLIENT-ARC-07-OFFICIAL-CONSUMER-ADAPTER-I07 (kaynak-otorite retarget'ı, owner GO):
        // artık ORTAK `resolveClientAddress()` kullanılır — yapısal ClientAddress satırı
        // varsa (isCurrent=true, isPrimary önce) O KAZANIR; yoksa legacy flat kolona
        // (`Client.address/city/district/region/postalCode`) AÇIKÇA düşer. Legacy yazım
        // yolu DURDURULMADI (§49.6 D05 Stage 1); bu yalnız OKUMA kaynağını değiştirir.
        address: resolveClientAddress({
          address: caseData.client?.address,
          city: caseData.client?.city,
          district: caseData.client?.district,
          region: caseData.client?.region,
          postalCode: caseData.client?.postalCode,
          addresses: (caseData.client as any)?.addresses,
        }).line || undefined,
      },
      ...(identityNotice ? { identityNotice } : {}),
      debtor: {
        name: debtor?.name || "Borçlu",
        identityNo: debtor?.identityNo || undefined,
        address: (debtor?.addresses as any)?.primary,
      },
      lawyer: lawyer
        ? {
            name: `${lawyer.name} ${lawyer.surname}`,
            barNumber: lawyer.barNumber || undefined,
          }
        : undefined,
      amounts: {
        principal,
        interest: accrued.available ? round2(accrued.total) : null,
        expenses,
        total: accrued.available ? round2(principal + accrued.total + expenses) : null,
        ...(accrued.available ? {} : { interestUnavailableReason: accrued.reason }),
      },
      dates: {
        created: caseData.createdAt,
        dueDate: caseData.startDate || undefined,
      },
      formType: caseData.formType?.code,
      notes: caseData.notes || undefined,
    };
  }

  /**
   * Tutar basan belgenin verisi. Faiz hesaplanamadıysa toplam da bilinmez: belge üretilmez (owner 25.12.2026).
   *
   * <remarks>Çağrıldığı yerler: ödeme emri, haciz müzekkeresi, satış talebi, UYAP XML, 89/1-2-3, alacak haczi talebi.</remarks>
   */
  private async printableDocumentData(caseId: string, tenantId?: string, identityAccess?: CaseDocumentIdentityAccess): Promise<DocumentData> {
    return (await this.prepareDocumentData(caseId, tenantId, identityAccess, true)) as DocumentData;
  }

  // Ödeme emri PDF oluştur
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DocumentController.getPaymentOrder() → GET /documents/case/:caseId/payment-order (ödeme emri PDF)
  /// </remarks>
  async generatePaymentOrder(caseId: string, tenantId?: string, actorUserId?: string): Promise<Buffer> {
    const data = await this.printableDocumentData(caseId, tenantId, { actorUserId, document: 'ODEME_EMRI', format: 'PDF' });
    const docDefinition = this.templateService.getPaymentOrderTemplate(data);
    return this.generatePdf(docDefinition);
  }

  // Haciz müzekkeresi PDF oluştur
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DocumentController.getSeizureNotice() → POST /documents/case/:caseId/seizure-notice (haciz müzekkeresi PDF)
  /// </remarks>
  async generateSeizureNotice(
    caseId: string,
    targetType: string,
    targetDetails: any,
    tenantId?: string,
  ): Promise<Buffer> {
    const data = await this.printableDocumentData(caseId, tenantId);
    const docDefinition = this.templateService.getSeizureNoticeTemplate(
      data,
      targetType,
      targetDetails
    );
    return this.generatePdf(docDefinition);
  }

  // Satış talebi PDF oluştur
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DocumentController.getSaleRequest() → POST /documents/case/:caseId/sale-request (satış talebi PDF)
  /// </remarks>
  async generateSaleRequest(caseId: string, assetDetails: any, tenantId?: string): Promise<Buffer> {
    const data = await this.printableDocumentData(caseId, tenantId);
    const docDefinition = this.templateService.getSaleRequestTemplate(data, assetDetails);
    return this.generatePdf(docDefinition);
  }

  // PDF oluştur (basit versiyon - gerçek implementasyon için pdfmake kullanılacak)
  private async generatePdf(docDefinition: TDocumentDefinitions): Promise<Buffer> {
    // Basit bir text-based PDF simülasyonu
    // Gerçek implementasyonda pdfmake kullanılacak
    const content = JSON.stringify(docDefinition, null, 2);
    return Buffer.from(content, "utf-8");
  }

  // UYAP XML formatı oluştur
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DocumentController.getUyapXml() → GET /documents/case/:caseId/uyap-xml (UYAP XML belge üretimi)
  /// </remarks>
  async generateUyapXml(caseId: string, tenantId?: string, actorUserId?: string): Promise<string> {
    const data = await this.printableDocumentData(caseId, tenantId, { actorUserId, document: 'UYAP_XML', format: 'XML' });

    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<IcraTakip>
${data.identityNotice ? `  <!--${xmlCommentText(data.identityNotice)}-->\n` : ""}  <DosyaNo>${data.fileNumber}</DosyaNo>
  <TakipTuru>${data.formType || "GENEL"}</TakipTuru>
  <Alacakli>
    <AdSoyad>${data.creditor.name}</AdSoyad>
    <TCKimlikNo>${data.creditor.identityNo || ""}</TCKimlikNo>
    <Adres>${data.creditor.address || ""}</Adres>
  </Alacakli>
  <Borclu>
    <AdSoyad>${data.debtor.name}</AdSoyad>
    <TCKimlikNo>${data.debtor.identityNo || ""}</TCKimlikNo>
    <Adres>${data.debtor.address || ""}</Adres>
  </Borclu>
  <AlacakBilgileri>
    <AsilAlacak>${data.amounts.principal}</AsilAlacak>
    <Faiz>${data.amounts.interest}</Faiz>
    <Masraf>${data.amounts.expenses}</Masraf>
    <Toplam>${data.amounts.total}</Toplam>
  </AlacakBilgileri>
  <Tarih>${data.dates.created.toISOString()}</Tarih>
</IcraTakip>`;

    return xml;
  }

  // 89/1 Haciz İhbarnamesi PDF oluştur
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DocumentController.getIhbarname89_1() → POST /documents/case/:caseId/ihbarname-89-1 (89/1 ihbarname PDF)
  /// </remarks>
  async generateIhbarname89_1(
    caseId: string,
    thirdPartyDetails: {
      name: string;
      type: "BANKA" | "ISVEREN" | "KIRACI" | "DIGER";
      identityNo?: string;
      address?: string;
    },
    tenantId?: string,
  ): Promise<Buffer> {
    const data = await this.printableDocumentData(caseId, tenantId);
    const docDefinition = this.templateService.getIhbarname89_1Template(data, thirdPartyDetails);
    return this.generatePdf(docDefinition);
  }

  // 89/2 Haciz İhbarnamesi PDF oluştur
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DocumentController.getIhbarname89_2() → POST /documents/case/:caseId/ihbarname-89-2 (89/2 ihbarname PDF)
  /// </remarks>
  async generateIhbarname89_2(
    caseId: string,
    thirdPartyDetails: {
      name: string;
      type: "BANKA" | "ISVEREN" | "KIRACI" | "DIGER";
      identityNo?: string;
      address?: string;
      firstIhbarnameDate: string;
    },
    tenantId?: string,
  ): Promise<Buffer> {
    const data = await this.printableDocumentData(caseId, tenantId);
    const docDefinition = this.templateService.getIhbarname89_2Template(data, thirdPartyDetails);
    return this.generatePdf(docDefinition);
  }

  // 89/3 Haciz İhbarnamesi PDF oluştur
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DocumentController.getIhbarname89_3() → POST /documents/case/:caseId/ihbarname-89-3 (89/3 ihbarname PDF)
  /// </remarks>
  async generateIhbarname89_3(
    caseId: string,
    thirdPartyDetails: {
      name: string;
      type: "BANKA" | "ISVEREN" | "KIRACI" | "DIGER";
      identityNo?: string;
      address?: string;
      firstIhbarnameDate: string;
      secondIhbarnameDate: string;
    },
    tenantId?: string,
  ): Promise<Buffer> {
    const data = await this.printableDocumentData(caseId, tenantId);
    const docDefinition = this.templateService.getIhbarname89_3Template(data, thirdPartyDetails);
    return this.generatePdf(docDefinition);
  }

  // Alacak Haczi Talebi (Dosya Haczi) PDF oluştur
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - DocumentController.getAlacakHacziTalebi() → POST /documents/case/:caseId/alacak-haczi-talebi (alacak haczi talebi PDF)
  /// </remarks>
  async generateAlacakHacziTalebi(
    caseId: string,
    externalCaseDetails: {
      externalOffice: string;
      externalCaseNo: string;
      counterpartyName: string;
      claimAmount: number;
    },
    tenantId?: string,
  ): Promise<Buffer> {
    const data = await this.printableDocumentData(caseId, tenantId);
    const docDefinition = this.templateService.getAlacakHacziTalebiTemplate(data, externalCaseDetails);
    return this.generatePdf(docDefinition);
  }

  // Belge listesi
  async getDocumentTypes() {
    return [
      { code: "PAYMENT_ORDER", name: "Ödeme Emri", description: "İcra takibi ödeme emri" },
      { code: "SEIZURE_BANK", name: "Banka Haciz Müzekkeresi", description: "Banka hesaplarına haciz" },
      { code: "SEIZURE_VEHICLE", name: "Araç Haciz Müzekkeresi", description: "Araç üzerine haciz" },
      { code: "SEIZURE_PROPERTY", name: "Taşınmaz Haciz Müzekkeresi", description: "Taşınmaz üzerine haciz" },
      { code: "SEIZURE_SALARY", name: "Maaş Haczi Müzekkeresi", description: "Maaş haczi" },
      { code: "SALE_REQUEST", name: "Satış Talebi", description: "Hacizli mal satış talebi" },
      { code: "IHBARNAME_89_1", name: "89/1 Haciz İhbarnamesi", description: "Birinci haciz ihbarnamesi (İİK m. 89/1)" },
      { code: "IHBARNAME_89_2", name: "89/2 Haciz İhbarnamesi", description: "İkinci haciz ihbarnamesi (İİK m. 89/2)" },
      { code: "IHBARNAME_89_3", name: "89/3 Haciz İhbarnamesi", description: "Üçüncü haciz ihbarnamesi (İİK m. 89/3)" },
      { code: "ALACAK_HACZI_TALEBI", name: "Alacak Haczi Talebi", description: "Dosya haczi / alacak haczi talebi" },
      { code: "UYAP_XML", name: "UYAP XML", description: "UYAP entegrasyon dosyası" },
    ];
  }
}

import { Injectable, BadRequestException, HttpException, NotFoundException, Optional } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { effectiveClientIdentityColumns } from '../client/client-effective-identity';
import { CaseViewScopeService, requireCaseViewScope } from '../case/case-view-scope.service';
import { UyapXmlBuilderService } from './uyap-xml-builder.service';
import { DEFAULT_INTEREST_BLOCK_MESSAGE, exportInterestLines, UYAP_MAPPED_INTEREST_TYPES, UyapCaseMapperService } from './uyap-case-mapper.service';
import { UyapDocumentService } from './uyap-document.service';
import { exportedClaims, missingInterestWarnings, type ExportedClaimRow } from './uyap-export-claim-rows';
import { ExportResultDto, ExportStop } from './dto/uyap-export.dto';
import { RateProviderService } from '../interest-engine/rates/rate-provider.service';
import { findCaseOutputBlock, findIlamRecordWarning } from '../template-engine/case-output-boundary';
import { requireFilingInterest } from '../template-engine/filing-claims';
import { interestCodeUnverifiedMessage } from '../template-engine/interest-code-gate';
import { INTEREST_OUTSIDE_MESSAGE, INTEREST_RATE_UNVERIFIED_MESSAGE, interestUndecidedMessage } from '../template-engine/interest-rate-gate';
import { MIXED_INTEREST_PENDING_MESSAGE } from '../template-engine/split-interest-sentence';
import { compareInterestClaims, interestDifferenceMessage, type InterestDifference, type TakipTalebiInterestClaim } from '../template-engine/takip-talebi-interest-parity';
import { NO_ACTIVE_CLAIM_MESSAGE, NO_CLAIM_UYAP_MESSAGE } from '../template-engine/template-case-classification';
import { TemplateEngineService } from '../template-engine/template-engine.service';

/** Gerçek kişinin ad VE soyadı ayrı alanlarda (boşluk dışı) kayıtlı mı. Tam ad (`name`) yerine GEÇMEZ. */
function hasSeparateFullName(person: { firstName?: string | null; lastName?: string | null }): boolean {
  return Boolean(person.firstName?.trim()) && Boolean(person.lastName?.trim());
}

/** K-3 hata metni: taraf, nedeni ve kullanıcının yapacağı düzeltme (kayıt kartında ad / soyad). */
function missingSeparateNameError(rol: 'Müvekkil' | 'Borçlu', gorunenAd: string | null | undefined, kart: 'Müvekkil' | 'Borçlu'): string {
  return (
    `${rol} "${gorunenAd || '-'}": gerçek kişi ad ve soyadı ayrı alanlarda kayıtlı değil. UYAP e-Takip dosyası gerçek ` +
    `kişide ad ve soyad ister; tam addan bölme yapılmaz. ${kart} kartında ad ve soyadı girip yeniden deneyin.`
  );
}

/**
 * UYAP e-Takip Export Orchestration Service
 * 
 * Case verilerini UYAP XML formatına dönüştürür ve export eder.
 */
@Injectable()
export class UyapExportService {
  constructor(
    private prisma: PrismaService,
    private xmlBuilder: UyapXmlBuilderService,
    private caseMapper: UyapCaseMapperService,
    private documentService: UyapDocumentService,
    // K-EK-09: yalnız dosya görünüm kapsamı bayrağı açıkken kullanılır; bayrak açık + servis yok → 403 (fail-closed).
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
    // S19: takip talebi ile faiz karşılaştırması; servis yoksa çıktı verilmez (fail-closed).
    @Optional() private readonly templateEngine?: TemplateEngineService,
    @Optional() private readonly rateProvider: RateProviderService = new RateProviderService(prisma),
  ) {}

  /**
   * Tek bir case'i XML olarak export et
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - UyapExportController.exportSingle() → POST /uyap-export/single (tek dosya XML export)
  /// - UyapExportController.downloadSingle() → GET /uyap-export/download/:caseId (tek dosya XML download)
  /// </remarks>
  async exportSingleCase(
    caseId: string,
    tenantId: string,
    includeDocuments = false,
    actorUserId?: string,
  ): Promise<ExportResultDto> {
    // Case'in tenant'a ait olduğunu kontrol et
    const caseData = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
      select: { id: true, fileNumber: true },
    });

    if (!caseData) {
      throw new BadRequestException('Dosya bulunamadı');
    }

    const warnings: string[] = [];
    const errors: string[] = [];

    // Validasyonları kontrol et
    const validationResult = await this.validateCaseForExport(caseId, tenantId);
    warnings.push(...validationResult.warnings);
    
    if (validationResult.errors.length > 0) {
      errors.push(...validationResult.errors);
      return {
        success: false,
        code: validationResult.code,
        reason: validationResult.reason,
        fileName: '',
        fileSize: 0,
        caseCount: 0,
        errors,
        warnings,
      };
    }

    // e-Takip dosyası oluştur
    const etakipDosyasi = await this.caseMapper.mapCasesToETakipDosyasi(
      [caseId],
      tenantId,
      actorUserId,
    );
    warnings.push(...etakipDosyasi.takipTalepleri.flatMap((talep) => talep.kimlikNotu ?? [])); // Y-60

    // XML oluştur
    const xml = this.xmlBuilder.buildXml(etakipDosyasi);
    const fileName = `etakip_${caseData.fileNumber}_${Date.now()}.xml`;

    return {
      success: true,
      fileName,
      fileSize: Buffer.byteLength(xml, 'utf8'),
      caseCount: 1,
      xml,
      warnings,
    };
  }

  /**
   * Birden fazla case'i toplu XML olarak export et
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - UyapExportController.exportBatch() → POST /uyap-export/batch (toplu XML export)
  /// - UyapExportController.downloadBatch() → POST /uyap-export/batch/download (toplu XML download)
  /// </remarks>
  async exportBatchCases(
    caseIds: string[],
    tenantId: string,
    batchName?: string,
    includeDocuments = false,
    actorUserId?: string,
    /** Eski çağrı imzası: indirme ucu verir. Bir dosya bile geçmezse zaten her uçta hiçbiri verilmez. */
    _allOrNothing = true,
  ): Promise<ExportResultDto> {
    // K-EK-09: dosya kimlikleri GÖVDEDEN gelir ve güvenilmezdir. Biri bile aktörün kapsamında değilse (ya da yoksa) bütün istek
    // aynı 404'ü alır; kaç dosyanın gizli olduğu söylenmez, XML üretilmez. Bayrak kapalı → ek sorgu yok, bugünkü 400 sürer.
    const visibleCase = await requireCaseViewScope(this.caseViewScope)?.caseRowFilter(tenantId, actorUserId);
    if (visibleCase) {
      const requested = [...new Set(caseIds)];
      const visible = await this.prisma.case.count({ where: { AND: [visibleCase], id: { in: requested } } });
      if (visible !== requested.length) throw new NotFoundException('Dosya bulunamadı');
    }

    // Tüm case'lerin tenant'a ait olduğunu kontrol et
    const cases = await this.prisma.case.findMany({
      where: { id: { in: caseIds }, tenantId },
      select: { id: true, fileNumber: true },
    });

    if (cases.length !== caseIds.length) {
      throw new BadRequestException(
        `${caseIds.length - cases.length} dosya bulunamadı veya erişim yetkiniz yok`
      );
    }

    const warnings: string[] = [];
    const errors: string[] = [];
    const validCaseIds: string[] = [];
    let stop: ExportStop = {};

    // Her case için validasyon
    for (const caseId of caseIds) {
      const validationResult = await this.validateCaseForExport(caseId, tenantId);
      
      if (validationResult.errors.length > 0) {
        const caseInfo = cases.find(c => c.id === caseId);
        errors.push(`${caseInfo?.fileNumber}: ${validationResult.errors.join(', ')}`);
        if (!stop.code) stop = { code: validationResult.code, reason: validationResult.reason };
      } else {
        validCaseIds.push(caseId);
        warnings.push(...validationResult.warnings.map(w => 
          `${cases.find(c => c.id === caseId)?.fileNumber}: ${w}`
        ));
      }
    }

    // Toplu istekte tek ret bütün çıktıyı durdurur: eksik dosya kümesi "tamam" gibi görünmesin (indirme ucu K-3 ile aynı)
    if (errors.length > 0 || validCaseIds.length === 0) {
      return {
        success: false,
        ...stop,
        fileName: '',
        fileSize: 0,
        caseCount: 0,
        errors,
        warnings,
      };
    }

    // e-Takip dosyası oluştur
    const etakipDosyasi = await this.caseMapper.mapCasesToETakipDosyasi(
      validCaseIds,
      tenantId,
      actorUserId,
    );
    warnings.push(...etakipDosyasi.takipTalepleri.flatMap((talep) => (talep.kimlikNotu ? `${talep.dosyaBelirleyici}: ${talep.kimlikNotu}` : []))); // Y-60

    // XML oluştur
    const xml = this.xmlBuilder.buildXml(etakipDosyasi);
    const fileName = batchName 
      ? `etakip_${batchName}_${Date.now()}.xml`
      : `etakip_toplu_${validCaseIds.length}_dosya_${Date.now()}.xml`;

    return {
      success: true,
      fileName,
      fileSize: Buffer.byteLength(xml, 'utf8'),
      caseCount: validCaseIds.length,
      xml,
      warnings,
    };
  }

  /**
   * Case'in UYAP export için uygun olup olmadığını kontrol et
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - UyapExportController.validateCase() → GET /uyap-export/validate/:caseId (export uygunluk kontrolü)
  /// - UyapExportService.exportSingleCase() → tek dosya export öncesi validasyon
  /// - UyapExportService.exportBatchCases() → toplu export öncesi validasyon
  /// </remarks>
  async validateCaseForExport(caseId: string, tenantId: string): Promise<{
    isValid: boolean;
    errors: string[];
    warnings: string[];
    /** Takip talebi ile UYAP dosyası arasındaki faiz farkları (alan alan). */
    farklar: InterestDifference[];
  } & ExportStop> {
    const errors: string[] = [];
    const warnings: string[] = [];
    let farklar: InterestDifference[] = [];
    let stop: ExportStop = {};
    // Üretilemeyecek dosya: neden, dosya numarasıyla birlikte öteki doğrulama hataları gibi bildirilir
    const stopWith = (error: unknown) => {
      if (!(error instanceof HttpException)) throw error;
      errors.push(error.message);
      const { code, reason } = error.getResponse() as ExportStop;
      if (!stop.code) stop = { code, reason };
    };

    const caseData = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
      include: {
        caseClients: { include: { client: true } },
        debtors: {
          where: { lifecycleStatus: 'ACTIVE' },
          include: { debtor: true },
        },
        dues: true,
        claimItems: true,
      },
    });

    if (!caseData) {
      errors.push('Dosya bulunamadı');
      return { isValid: false, errors, warnings, farklar };
    }

    // YR-1: ilam bölümünü yazmayan çıktı ilamlı / nafaka dosyasında üretilmez
    const outputBlock = await findCaseOutputBlock(this.prisma, caseId, tenantId);
    if (outputBlock) errors.push(outputBlock.message);
    const ilamWarning = await findIlamRecordWarning(this.prisma, caseId, tenantId);
    if (ilamWarning) warnings.push(ilamWarning);

    // Müvekkil kontrolü
    if (!caseData.caseClients?.length) {
      errors.push('Dosyada müvekkil tanımlı değil');
    } else {
      for (const cc of caseData.caseClients) {
        const client = cc.client;
        const identity = effectiveClientIdentityColumns(client);
        if (!identity.tckn && !identity.vkn) {
          warnings.push(`Müvekkil ${client.displayName || client.name}: Kimlik numarası eksik`);
        }
        // K-3 (owner 22.11.2026): resmî UYAP exchange.dtd gerçek kişide `ad` ve `soyad` ZORUNLU tutar
        // (kisiTumBilgileri). Ayrı alanlarda yoksa dışa aktarım durur; tam addan bölme yapılmaz.
        if ((client.type === 'PERSON' || client.type === 'INDIVIDUAL') && !hasSeparateFullName(client)) {
          errors.push(missingSeparateNameError('Müvekkil', client.displayName || client.name, 'Müvekkil'));
        }
      }
    }

    // Borçlu kontrolü
    if (!caseData.debtors?.length) {
      errors.push('Dosyada aktif borçlu tanımlı değil');
    } else {
      for (const cd of caseData.debtors) {
        const debtor = cd.debtor;
        if (!debtor.tckn && !debtor.vkn && !debtor.identityNo) {
          warnings.push(`Borçlu ${debtor.name}: Kimlik numarası eksik`);
        }
        // K-3: gerçek kişi borçlu (INDIVIDUAL) için aynı kural; kurum / kamu / tereke yolları değişmez.
        if (debtor.type === 'INDIVIDUAL' && !hasSeparateFullName(debtor)) {
          errors.push(missingSeparateNameError('Borçlu', debtor.name, 'Borçlu'));
        }
      }
    }

    // Faiz oranı: takip talebi duruyorsa UYAP dosyası da aynı kod ve nedenle durur
    await requireFilingInterest(this.prisma, this.rateProvider, tenantId, caseData).catch(stopWith);

    // Alacak kalemi kontrolü
    let rows: ExportedClaimRow[] | null = null;
    try {
      rows = exportedClaims({ ...caseData, dues: caseData.dues ?? [], claimItems: caseData.claimItems ?? [] });
      warnings.push(...missingInterestWarnings(rows));
    } catch (error) {
      stopWith(error);
    }
    if (rows?.length === 0 && (caseData.dues?.length || caseData.claimItems?.length)) errors.push(NO_ACTIVE_CLAIM_MESSAGE);
    // Soru 69-A: alacak satırı olmayan (ya da tutarı sıfır) dosyadan alacaksız UYAP dosyası çıkmaz
    else if (rows && !rows.some((row) => Number(row.amount) > 0)) errors.push(NO_CLAIM_UYAP_MESSAGE);
    if (rows?.some((row) => row.interestType === 'TEMERRUT' && !row.noInterest)) errors.push(DEFAULT_INTEREST_BLOCK_MESSAGE);

    // S19: fark varsa kesin çıktı durur. Dosya başka nedenle zaten durmuşsa karşılaştırma yapılmaz.
    if (errors.length === 0 && !this.templateEngine) errors.push('Takip talebi ile faiz karşılaştırması yapılamadı; UYAP dosyası oluşturulmadı.');
    let claim: TakipTalebiInterestClaim | null = null;
    if (errors.length === 0 && rows && this.templateEngine) {
      try {
        claim = await this.templateEngine.getTakipTalebiInterestClaim(caseId, tenantId);
      } catch (error) {
        stopWith(error);
      }
    }
    if (claim && rows && this.templateEngine) {
      const undecided = claim.undecided ?? []; // soru 69-A
      const rateUnverified = undecided.length === 0 && claim.demanded && claim.rate === null; // soru 6-A: oran yokken fark listesi anlamsızdır
      const unverifiedCodes = claim.unverifiedCodes ?? []; // soru 22-A: kod doğrulanmadan iki çıktı da durur
      if (claim.outsideItems) errors.push(INTEREST_OUTSIDE_MESSAGE);
      if (undecided.length > 0) errors.push(interestUndecidedMessage(undecided));
      const comparable = errors.length === 0 && !rateUnverified && unverifiedCodes.length === 0;
      // Soru 23-A: bu dosyanın öteki UYAP yolundaki fark da kaydedilir; takip talebiyle birlikte hepsi durur
      const dispute = comparable ? await this.templateEngine.settleTakipUyap(caseId, tenantId, claim) : null;
      const own = comparable ? compareInterestClaims(claim, exportInterestLines(rows), UYAP_MAPPED_INTEREST_TYPES) : [];
      farklar = [...own, ...(dispute?.farklar ?? []).filter((d) => !own.some((o) => o.alan === d.alan && o.takipTalebi === d.takipTalebi && o.uyap === d.uyap))];
      if (rateUnverified) errors.push(INTEREST_RATE_UNVERIFIED_MESSAGE);
      else if (unverifiedCodes.length > 0) errors.push(interestCodeUnverifiedMessage(unverifiedCodes));
      if (farklar.length > 0) errors.push(interestDifferenceMessage(farklar));
      else if (dispute?.engel) errors.push(dispute.engel.message);
      else if (claim.awaitsSplitSentence && errors.length === 0) errors.push(MIXED_INTEREST_PENDING_MESSAGE); // soru 53-A
    }

    // UYAP birim kodu kontrolü
    if (!caseData.uyapBirimKodu) {
      warnings.push('UYAP birim kodu tanımlı değil');
    }

    return {
      isValid: errors.length === 0,
      ...stop,
      errors,
      warnings,
      farklar,
    };
  }

  /**
   * Export edilebilir dosyaları listele
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - UyapExportController.getExportableCases() → GET /uyap-export/exportable (export edilebilir aktif dosyalar)
  /// </remarks>
  async getExportableCases(tenantId: string, limit = 100, actorUserId?: string): Promise<{
    cases: Array<{
      id: string;
      fileNumber: string;
      clientName: string;
      debtorCount: number;
      hasWarnings: boolean;
    }>;
    total: number;
  }> {
    // K-EK-09: liste de toplam da yalnız aktörün görebildiği dosyalar (sınırdan ÖNCE süzülür); bayrak kapalı → bugünkü sorgu.
    const visibleCase = await requireCaseViewScope(this.caseViewScope)?.caseRowFilter(tenantId, actorUserId);
    const where = {
      tenantId,
      caseStatus: 'DERDEST' as const, // Sadece aktif dosyalar
      debtors: { some: { lifecycleStatus: 'ACTIVE' as const } },
      ...(visibleCase ? { AND: [visibleCase] } : {}),
    };
    const cases = await this.prisma.case.findMany({
      where,
      include: {
        caseClients: { include: { client: true } },
        debtors: { where: { lifecycleStatus: 'ACTIVE' } },
      },
      take: limit,
      orderBy: { createdAt: 'desc' },
    });

    const result = cases.map(c => ({
      id: c.id,
      fileNumber: c.fileNumber,
      clientName: c.caseClients[0]?.client?.displayName || c.caseClients[0]?.client?.name || '-',
      debtorCount: c.debtors.length,
      hasWarnings: !c.uyapBirimKodu || c.hasUyapWarning,
    }));

    const total = await this.prisma.case.count({ where });

    return { cases: result, total };
  }
}

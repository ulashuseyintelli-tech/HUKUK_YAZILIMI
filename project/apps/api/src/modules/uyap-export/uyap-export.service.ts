import { Injectable, BadRequestException, HttpException, NotFoundException, Optional } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { effectiveClientIdentityColumns } from '../client/client-effective-identity';
import { CaseViewScopeService, requireCaseViewScope } from '../case/case-view-scope.service';
import { DEFAULT_INTEREST_BLOCK_MESSAGE, exportInterestLines, UYAP_MAPPED_INTEREST_TYPES } from './uyap-case-mapper.service';
import { exportedClaims, missingInterestErrors, missingInterestWarnings, rateNotWrittenWarnings, unwritableInterestErrors, type ExportedClaimRow } from './uyap-export-claim-rows';
import { ExportResultDto, ExportStop } from './dto/uyap-export.dto';
import { RateProviderService } from '../interest-engine/rates/rate-provider.service';
import { filingDayOf } from '../interest-engine/orchestration/claim-item-input';
import { findCaseOutputBlock, findIlamRecordWarning } from '../template-engine/case-output-boundary';
import { requireFilingInterest } from '../template-engine/filing-claims';
import { interestCodeUnverifiedMessage } from '../template-engine/interest-code-gate';
import { INTEREST_OUTSIDE_MESSAGE, INTEREST_RATE_UNVERIFIED_MESSAGE, interestUndecidedMessage } from '../template-engine/interest-rate-gate';
import { compareInterestClaims, hasItemDemands, interestDifferenceMessage, type InterestDifference, type TakipTalebiInterestClaim } from '../template-engine/takip-talebi-interest-parity';
import { NO_ACTIVE_CLAIM_MESSAGE, NO_CLAIM_UYAP_MESSAGE } from '../template-engine/template-case-classification';
import { TemplateEngineService } from '../template-engine/template-engine.service';
import { unwrittenClaimMessage } from '../template-engine/unwritten-dues';
import { exportNeedsInstrumentData, instrumentDataUnavailableError } from '../template-engine/uyap-instrument-gate';
import { comparableLines, withScheduleRates } from '../template-engine/uyap-line-rates';
import { UYAP_FILE_NOT_AVAILABLE_CODE, UYAP_FILE_NOT_AVAILABLE_MESSAGE } from '../uyap/uyap-file-gate';
import { uyapParaKodu } from '../uyap/uyap-kod-eslemesi';

/** Gerçek kişinin ad VE soyadı ayrı alanlarda (boşluk dışı) kayıtlı mı. Tam ad (`name`) yerine GEÇMEZ. */
function hasSeparateFullName(person: { firstName?: string | null; lastName?: string | null }): boolean {
  return Boolean(person.firstName?.trim()) && Boolean(person.lastName?.trim());
}

/** Hiçbir istekte dosya verilmez. */
const NO_FILE = { success: false, fileName: '', fileSize: 0, caseCount: 0 } as const;

/** K-3 hata metni: taraf, nedeni ve kullanıcının yapacağı düzeltme (kayıt kartında ad / soyad). */
function missingSeparateNameError(rol: 'Müvekkil' | 'Borçlu', gorunenAd: string | null | undefined, kart: 'Müvekkil' | 'Borçlu'): string {
  return (
    `${rol} "${gorunenAd || '-'}": gerçek kişi ad ve soyadı ayrı alanlarda kayıtlı değil. UYAP e-Takip dosyası gerçek ` +
    `kişide ad ve soyad ister; tam addan bölme yapılmaz. ${kart} kartında ad ve soyadı girip yeniden deneyin.`
  );
}

/**
 * Dosya ekranındaki UYAP dışa aktarımı. Dosyayı denetler ve engelleri söyler; UYAP'a yüklenecek dosya VERMEZ
 * (bkz. uyap/uyap-file-gate.ts). Her yanıtın son nedeni bu genel kapıdır.
 */
/** Uyarılar ve ilk müvekkil, aynı anda eklenen satırlarda da hep aynı sırayla gelir. */
const ADDED_ORDER = [{ createdAt: 'asc' as const }, { id: 'asc' as const }];

@Injectable()
export class UyapExportService {
  constructor(
    private prisma: PrismaService,
    // K-EK-09: yalnız dosya görünüm kapsamı bayrağı açıkken kullanılır; bayrak açık + servis yok → 403 (fail-closed).
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
    // S19: takip talebi ile faiz karşılaştırması; servis yoksa çıktı verilmez (fail-closed).
    @Optional() private readonly templateEngine?: TemplateEngineService,
    @Optional() private readonly rateProvider: RateProviderService = new RateProviderService(prisma),
  ) {}

  /** Tek dosya isteği: engeller ve genel kapı nedeni döner, dosya verilmez. */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - UyapExportController.exportSingle() → POST /uyap-export/single
  /// - UyapExportController.downloadSingle() → GET /uyap-export/download/:caseId
  /// </remarks>
  async exportSingleCase(caseId: string, tenantId: string, _includeDocuments = false, actorUserId?: string): Promise<ExportResultDto> {
    const caseData = await this.prisma.case.findFirst({ where: { id: caseId, tenantId }, select: { id: true } });
    if (!caseData) throw new BadRequestException('Dosya bulunamadı');
    const { code, reason, errors, warnings } = await this.validateCaseForExport(caseId, tenantId, actorUserId);
    return { ...NO_FILE, code, reason, errors, warnings };
  }

  /** Toplu istek: her dosyanın kendi engeli numarasıyla, genel kapı nedeni bir kez söylenir; dosya verilmez. */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - UyapExportController.exportBatch() → POST /uyap-export/batch (engellerin listesi)
  /// - UyapExportController.downloadBatch() → POST /uyap-export/batch/download (indirme isteği)
  /// </remarks>
  async exportBatchCases(
    requestedIds: string[],
    tenantId: string,
    _batchName?: string,
    _includeDocuments = false,
    actorUserId?: string,
    _allOrNothing = true,
  ): Promise<ExportResultDto> {
    // K-EK-09: dosya kimlikleri GÖVDEDEN gelir ve güvenilmezdir. Biri bile aktörün kapsamında değilse (ya da yoksa) bütün istek
    // aynı 404'ü alır; kaç dosyanın gizli olduğu söylenmez, XML üretilmez. Bayrak kapalı → ek sorgu yok, bugünkü 400 sürer.
    const caseIds = [...new Set(requestedIds)]; // aynı dosya iki kez seçilmişse bir kez işlenir
    const visibleCase = await requireCaseViewScope(this.caseViewScope)?.caseRowFilter(tenantId, actorUserId);
    if (visibleCase) {
      const visible = await this.prisma.case.count({ where: { AND: [visibleCase], id: { in: caseIds } } });
      if (visible !== caseIds.length) throw new NotFoundException('Dosya bulunamadı');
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
    let stop: ExportStop = { code: UYAP_FILE_NOT_AVAILABLE_CODE };
    for (const caseId of caseIds) {
      const fileNumber = cases.find((c) => c.id === caseId)?.fileNumber;
      const result = await this.validateCaseForExport(caseId, tenantId, actorUserId);
      const own = result.errors.filter((error) => error !== UYAP_FILE_NOT_AVAILABLE_MESSAGE);
      if (own.length > 0) errors.push(`${fileNumber}: ${own.join(', ')}`);
      else warnings.push(...result.warnings.map((w) => `${fileNumber}: ${w}`));
      if (stop.code === UYAP_FILE_NOT_AVAILABLE_CODE && own.length > 0) stop = { code: result.code, reason: result.reason };
    }
    return { ...NO_FILE, ...stop, errors: [...errors, UYAP_FILE_NOT_AVAILABLE_MESSAGE], warnings };
  }

  /**
   * Dosyanın UYAP engelleri. Takip talebini de durduran engeller (faiz farkı, doğrulanmamış oran ya da kod, alacaksız dosya)
   * burada görünür; en sonda her dosya için genel kapı nedeni yazılır.
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - UyapExportController.validateCase() → GET /uyap-export/validate/:caseId (export uygunluk kontrolü)
  /// - UyapExportService.exportSingleCase() → tek dosya isteği
  /// - UyapExportService.exportBatchCases() → toplu istek
  /// </remarks>
  async validateCaseForExport(caseId: string, tenantId: string, actorUserId?: string): Promise<{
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
        caseClients: { orderBy: ADDED_ORDER, include: { client: true } },
        debtors: {
          where: { lifecycleStatus: 'ACTIVE' },
          orderBy: ADDED_ORDER,
          include: { debtor: true },
        },
        dues: { orderBy: ADDED_ORDER },
        claimItems: { orderBy: [{ sortOrder: 'asc' }, ...ADDED_ORDER] }, // takip talebiyle aynı sıra
        caseInstruments: { select: { id: true } },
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
      warnings.push(...missingInterestWarnings(rows), ...rateNotWrittenWarnings(rows));
    } catch (error) {
      stopWith(error);
    }
    if (rows?.length === 0 && (caseData.dues?.length || caseData.claimItems?.length)) errors.push(NO_ACTIVE_CLAIM_MESSAGE);
    // Soru 69-A: alacak satırı olmayan (ya da tutarı sıfır) dosyadan alacaksız UYAP dosyası çıkmaz
    else if (rows && !rows.some((row) => Number(row.amount) > 0)) errors.push(NO_CLAIM_UYAP_MESSAGE);
    if (rows?.some((row) => row.interestType === 'TEMERRUT' && !row.noInterest)) errors.push(DEFAULT_INTEREST_BLOCK_MESSAGE);

    const needsInstrument = exportNeedsInstrumentData({ ...caseData, caseInstruments: caseData.caseInstruments ?? [], claimItems: caseData.claimItems ?? [] });
    // S19: fark varsa kesin çıktı durur. Dosya başka nedenle zaten durmuşsa karşılaştırma yapılmaz.
    if (errors.length === 0 && !this.templateEngine) errors.push('Takip talebi ile faiz karşılaştırması yapılamadı; UYAP dosyası oluşturulmadı.');
    let claim: TakipTalebiInterestClaim | null = null;
    if (errors.length === 0 && rows && this.templateEngine) {
      try {
        claim = await this.templateEngine.getTakipTalebiInterestClaim(caseId, tenantId, actorUserId);
      } catch (error) {
        stopWith(error);
      }
    }
    if (claim && rows && this.templateEngine) {
      const undecided = claim.undecided ?? []; // soru 69-A
      const rateUnverified = undecided.length === 0 && claim.demanded && claim.rate === null && !hasItemDemands(claim); // soru 6-A: oran yokken fark listesi anlamsızdır
      const unverifiedCodes = claim.unverifiedCodes ?? []; // soru 22-A: kod doğrulanmadan iki çıktı da durur
      if (claim.outsideItems) errors.push(INTEREST_OUTSIDE_MESSAGE);
      if (undecided.length > 0) errors.push(interestUndecidedMessage(undecided));
      const comparable = errors.length === 0 && !rateUnverified && unverifiedCodes.length === 0;
      // Soru 23-A: bu dosyanın öteki UYAP yolundaki fark da kaydedilir; takip talebiyle birlikte hepsi durur
      const dispute = comparable ? await this.templateEngine.settleTakipUyap(caseId, tenantId, claim) : null;
      // Çek / senet dosyasında bu çıktı hiç yazılmaz: takip talebini durdurmayan satır farkı da söylenmez (TakipUyapDisputeService ile aynı kural)
      // Takip kuruyla çevrilen alacakta takip talebi Türk Lirası faizini yazar; döviz satırıyla ham karşılaştırma olmayan bir fark söylerdi
      const filingDay = filingDayOf(caseData.caseDate ?? caseData.startDate);
      const lines = exportInterestLines(rows);
      const ratedLines = () => (claim!.onTlEquivalent ? comparableLines(this.rateProvider, tenantId, caseData, filingDay, lines, true) : withScheduleRates(this.rateProvider, tenantId, filingDay, lines));
      const own = comparable && !needsInstrument ? compareInterestClaims(claim, await ratedLines(), UYAP_MAPPED_INTEREST_TYPES) : [];
      farklar = [...own, ...(dispute?.farklar ?? []).filter((d) => !own.some((o) => o.alan === d.alan && o.takipTalebi === d.takipTalebi && o.uyap === d.uyap))];
      if (rateUnverified) errors.push(claim.rateStop ?? INTEREST_RATE_UNVERIFIED_MESSAGE);
      else if (unverifiedCodes.length > 0) errors.push(interestCodeUnverifiedMessage(unverifiedCodes));
      if (farklar.length > 0) errors.push(interestDifferenceMessage(farklar));
      else if (dispute?.engel) errors.push(dispute.engel.message);
      else if (claim.awaitsSplitSentence && errors.length === 0) errors.push(claim.awaitsSplitSentence.message); // soru 53-A
      if (claim.unwrittenClaim) errors.push(unwrittenClaimMessage(claim.unwrittenClaim)); // eksik alacakla dosya hazırlanmaz
    }

    // Satırın faizi ya da para birimi yazılamıyorsa bu, uyarıyla geçilmez (karşılaştırmadan SONRA: farkın kaydını engellemez)
    if (rows) {
      errors.push(...missingInterestErrors(rows));
      if (errors.length === 0) errors.push(...unwritableInterestErrors(rows));
      for (const currency of new Set(rows.map((row) => row.currency))) {
        const para = uyapParaKodu(currency);
        if (!para.ok) errors.push(`${para.neden}. Başka para birimi yazılmaz.`);
      }
    }
    if (needsInstrument) stopWith(instrumentDataUnavailableError());
    // Özel engel varsa yanıtın kodu onundur; yalnız genel kapı kaldıysa kapınındır
    if (errors.length === 0) stop = { code: UYAP_FILE_NOT_AVAILABLE_CODE };
    errors.push(UYAP_FILE_NOT_AVAILABLE_MESSAGE);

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
        caseClients: { orderBy: ADDED_ORDER, include: { client: true } },
        debtors: { where: { lifecycleStatus: 'ACTIVE' } },
      },
      take: limit,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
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

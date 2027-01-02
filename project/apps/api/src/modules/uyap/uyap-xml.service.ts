import { BadRequestException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { addressRows } from '@/common/f03-read-fields';
import { documentedPresentmentDate } from '../../common/presentment-day';
import { assertCaseOutputAllowed } from '../template-engine/case-output-boundary';
import { filingDayOf, toISO } from '../interest-engine/orchestration/claim-item-input';
import { assertInterestCodesVerified } from '../template-engine/interest-code-gate';
import { comparableLines, withScheduleRates } from '../template-engine/uyap-line-rates';
import { assertClaimFullyWritten } from '../template-engine/unwritten-dues';
import { interestRateUnverifiedError, interestOutsideError, interestUndecidedError, isAccruedInterestPeriod, undecidedInterestLabels } from '../template-engine/interest-rate-gate';
import { compareInterestClaims, hasItemDemands, interestDifferenceMessage, writtenXmlLines } from '../template-engine/takip-talebi-interest-parity';
import { isTemplateEligibleClaimItem, NO_ACTIVE_CLAIM_CODE, NO_ACTIVE_CLAIM_MESSAGE, NO_CLAIM_CODE, NO_CLAIM_UYAP_MESSAGE, resolveProceedingSelection } from '../template-engine/template-case-classification';
import { practisingCaseLawyers } from '../template-engine/document-party';
import { TemplateEngineService } from '../template-engine/template-engine.service';
import { dueSyncSourceDueId } from '../case/due-canonical-overlay';
import { exportNeedsInstrumentData, instrumentDataUnavailableError } from '../template-engine/uyap-instrument-gate';
import { resolveClientAddress } from '../client/client-address-resolver';
import { effectiveDebtorAddress } from '../debtor/address-verification-basis';
import { protectCaseDocumentClients } from '../client/client-document-identity';
import { AuditService } from '../audit/audit.service';
import { RateProviderService } from '../interest-engine/rates/rate-provider.service';
import { describeWithInterestPeriod } from '../template-engine/recorded-interest-period';
import { filingInterestStartOf, requireFilingInterest, type FilingInterestStart } from '../template-engine/filing-claims';
import type { CaseInstrument, ClaimItemType, DueType } from '@prisma/client';
import {
  resolveDormantNumericInterestProjection,
  type NumericInterestProjectionAdapterResult,
} from './numeric-interest-projection.adapter';
import { UYAP_FILE_NOT_AVAILABLE_MESSAGE, uyapFileNotAvailableError } from './uyap-file-gate';
import { buildInternalCheckXml, type UyapCheckAdres, type UyapCheckBelge, type UyapCheckData, type UyapCheckFaiz, type UyapCheckIlam, type UyapCheckKalem, type UyapCheckTaraf } from './uyap-internal-check-xml';
import { UYAP_ALACAKLI_ROLU, uyapBorcluRolu, uyapKalemKodu, uyapParaKodu, uyapTakipKodlari, type UyapParaKodu, type UyapRol } from './uyap-kod-eslemesi';

/**
 * UYAP e-Takip hazırlığı. UYAP'a yüklenecek dosya VERMEZ (bkz. uyap-file-gate.ts); dosyanın kendi eksiği varsa önce onu söyler.
 *
 * `buildInternalCheckXml()` yalnız testlerin kullandığı iç doğrulama verisidir (NOT PROVEN CONTRACT-COMPLIANT). Kod listeleri
 * `config/uyap-resmi-kod-listesi.ts`, eşleme kuralları `uyap-kod-eslemesi.ts` dosyasındadır.
 */
type Reader = { actorUserId?: string | null } | typeof UYAP_SUBMISSION_IDENTITY;

/** Okunan alacak kalemi; UYAP kodu, takibin türü belli olunca verilir. */
type KalemKaydi = Omit<UyapCheckKalem, 'kalemKodu'> & { itemType: ClaimItemType; kaynak?: DueType; dovizli: boolean; vergiler: boolean; oranCizelgeli: boolean };

/** Y-60: XML bir kişiye değil gönderim işlemine verilir. */
export const UYAP_SUBMISSION_IDENTITY = 'UYAP_SUBMISSION' as const;

/** Aynı anda eklenen satırlar da hep aynı sırayla yazılır. */
const ADDED_ORDER = [{ createdAt: 'asc' as const }, { id: 'asc' as const }];

@Injectable()
export class UyapXmlService {
  constructor(
    private prisma: PrismaService,
    @Optional() private readonly auditService: AuditService = new AuditService(prisma),
    // S19: takip talebi ile faiz karşılaştırması; servis yoksa çıktı verilmez (fail-closed).
    @Optional() private readonly templateEngine?: TemplateEngineService,
    @Optional() private readonly rateProvider: RateProviderService = new RateProviderService(prisma),
  ) {}

  /**
   * UYAP'a yüklenecek dosya isteği. Dosyanın kendi engeli (ilam / kira, alacaksız dosya, faiz farkı, doğrulanmamış oran ya da
   * kod) önce söylenir; engel yoksa da dosya verilmez. Müvekkil numarası okunmaz, erişim izi yazılmaz.
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - UyapController.generateXmlFromCase() → GET /uyap/xml/case/:caseId
  /// - UyapController.downloadXmlFromCase() → GET /uyap/xml/case/:caseId/download
  /// - UyapController.submitXmlToUyap() → POST /uyap/xml/submit/:caseId
  /// </remarks>
  async generateFromCase(caseId: string, tenantId: string, reader?: Reader): Promise<string> {
    const { caseRecord } = await this.readCase(caseId, tenantId, reader);
    // Genel kapı bir gün açılsa da çek / senet dosyası, senet verisinin aktarımı doğrulanmadan çıkmaz
    if (exportNeedsInstrumentData(caseRecord)) throw instrumentDataUnavailableError();
    throw uyapFileNotAvailableError();
  }

  /** Yalnız testler: dosya kaydının UYAP yapısındaki karşılığı ve yazılamayan bilgiler. Hiçbir uçtan çağrılmaz. */
  async buildInternalCheckXml(caseId: string, tenantId: string, reader?: Reader): Promise<{ xml: string; eksikler: string[] }> {
    return buildInternalCheckXml(await this.getCaseDataForExchange(caseId, tenantId, reader));
  }

  // ==================== DOSYA KAYDI ====================

  /** Dosyayı okur ve kendi engeli varsa durur; kimlik erişim izi yazmaz. */
  private async readCase(caseId: string, tenantId: string, reader?: Reader) {
    const caseRecord = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
      include: {
        executionOffice: true,
        // C2-I08 E2: adres tek kanonik kaynaktan (resolveClientAddress) — I01/I03 sözleşmesi:
        // yalnız isCurrent=true, isPrimary desc + createdAt asc sıralı.
        caseClients: {
          orderBy: ADDED_ORDER,
          include: {
            client: {
              include: {
                addresses: {
                  where: { isCurrent: true },
                  orderBy: [{ isPrimary: 'desc' }, ...ADDED_ORDER],
                },
              },
            },
          },
        },
        lawyers: { orderBy: ADDED_ORDER, include: { lawyer: true } },
        debtors: { 
          where: { lifecycleStatus: 'ACTIVE' },
          orderBy: ADDED_ORDER,
          include: { 
            debtor: { include: { debtorAddresses: addressRows(true) } },
            selectedAddress: addressRows(true),
          } 
        },
        claimItems: { orderBy: [{ sortOrder: 'asc' }, ...ADDED_ORDER] }, // takip talebiyle aynı sıra
        dues: { orderBy: ADDED_ORDER }, // kalem kaydı olmayan eski dosyada faiz oranı kapısı
        caseInstruments: { select: { id: true } },
        formType: true,
        mahiyetTipi: true,
        takipTuru: { select: { code: true } },
      },
    });

    if (!caseRecord) {
      throw new NotFoundException('Dosya bulunamadı');
    }

    if (!caseRecord.debtors?.length) {
      throw new BadRequestException('Operasyonel çıktı için aktif borçlu bulunmuyor');
    }
    await assertCaseOutputAllowed(this.prisma, caseId, tenantId); // YR-1: kimlik erişim izinden ÖNCE
    // İptal / feragat edilmiş ve sanal kalem takip talebine girmez; bu çıktıya da girmez, dosyadaki eski tutara da düşülmez
    const claimItems = (caseRecord.claimItems ?? []).filter(isTemplateEligibleClaimItem);
    if (caseRecord.claimItems?.length && claimItems.length === 0) {
      throw new BadRequestException({ code: NO_ACTIVE_CLAIM_CODE, message: NO_ACTIVE_CLAIM_MESSAGE });
    }
    const demanded = claimItems.length ? claimItems.map((item) => item.demandedAmount ?? item.amount) : [caseRecord.principalAmount];
    if (!demanded.some((amount) => Number(amount) > 0)) throw new BadRequestException({ code: NO_CLAIM_CODE, message: NO_CLAIM_UYAP_MESSAGE }); // soru 69-A
    const undecided = undecidedInterestLabels(claimItems.map((item) => ({ ...item, type: item.itemType })));
    if (undecided.length > 0) throw interestUndecidedError(undecided); // soru 69-A: kalem eşlemesinin teknik iletisinden önce
    await requireFilingInterest(this.prisma, this.rateProvider, tenantId, caseRecord); // oran kapısı: takip talebiyle aynı kod ve neden
    // Başlangıç kuralı iptal / feragat edilen işlemiş faizi de görmelidir: süzülmeden ÖNCE kurulur
    const interestStartOf = filingInterestStartOf(caseRecord);
    caseRecord.claimItems = claimItems;
    const alacakKalemleri = this.buildAlacakKalemleri(caseRecord, interestStartOf);
    await this.assertInterestMatchesTakipTalebi(caseRecord, tenantId, interestStartOf, reader === UYAP_SUBMISSION_IDENTITY ? undefined : reader?.actorUserId ?? undefined);

    return { caseRecord, alacakKalemleri };
  }

  private async getCaseDataForExchange(caseId: string, tenantId: string, reader?: Reader): Promise<UyapCheckData> {
    const { caseRecord, alacakKalemleri } = await this.readCase(caseId, tenantId, reader);
    const eksikler: string[] = [];

    const caseClientRows = (caseRecord.caseClients || []).map((cc) => cc.client);
    const { clients: creditorClients } =
      reader === UYAP_SUBMISSION_IDENTITY
        ? { clients: caseClientRows }
        : await protectCaseDocumentClients(this.prisma, this.auditService, tenantId, caseId, caseClientRows, (client) => {
            const { kisi, kurum } = this.clientToTaraf(client, UYAP_ALACAKLI_ROLU);
            return [kisi?.tcKimlikNo, kurum?.vergiNo, kurum?.mersisNo];
          }, {
            actorUserId: reader?.actorUserId, document: 'UYAP_E_TAKIP', format: 'XML',
          });
    const taraflar: UyapCheckTaraf[] = creditorClients.map((client) => this.clientToTaraf(client, UYAP_ALACAKLI_ROLU));
    for (const cd of caseRecord.debtors || []) {
      const rol = uyapBorcluRolu(cd.role);
      if (!rol.ok) eksikler.push(rol.neden);
      taraflar.push(this.debtorToTaraf(cd.debtor, cd, rol.ok ? rol.kod : null));
    }
    if (taraflar.some((taraf) => taraf.kisi)) eksikler.push('gerçek kişinin cinsiyeti: yazılmazsa UYAP yapısı "erkek" varsayıyor');
    if (taraflar.some((taraf) => taraf.kurum)) eksikler.push('kurumun kamu / özel ve harç durumu: yazılmazsa UYAP yapısı "özel" ve "harca tabi" varsayıyor');

    const instruments = await this.prisma.caseInstrument.findMany({ where: { caseId, tenantId }, orderBy: { id: 'asc' } });
    const selection = resolveProceedingSelection({ ...caseRecord, takipTuruCode: caseRecord.takipTuru?.code }, instruments.map((row) => row.instrumentType));
    const takip = uyapTakipKodlari(selection);
    if (!takip.ok) eksikler.push(takip.neden);
    eksikler.push('takip mahiyeti: dosyada UYAP listesindeki karşılığı seçilmiş değil');

    const ilamli = selection.kind === 'ILAMLI' || selection.kind === 'NAFAKA';
    return {
      takip: takip.ok ? takip.kod : null,
      taraflar,
      vekiller: practisingCaseLawyers(caseRecord.lawyers || []).flatMap(({ lawyer }) => (lawyer ? [{
        ad: lawyer.name || '',
        soyad: lawyer.surname || '',
        tcKimlikNo: lawyer.tckn || undefined,
        baroNo: lawyer.barNumber || undefined,
        adres: lawyer.address ? { adres: lawyer.address, il: lawyer.city || undefined } : undefined,
        telefon: lawyer.phone || undefined,
        faks: lawyer.fax || undefined,
        eposta: lawyer.email || undefined,
      }] : [])),
      belgeler: instruments.map((row) => this.instrumentToBelge(row)),
      alacakKalemleri: alacakKalemleri.map(({ itemType, kaynak, vergiler, dovizli, oranCizelgeli, ...kalem }) => {
        const kalemKodu = uyapKalemKodu(itemType, ilamli, kaynak);
        if (!kalemKodu.ok) eksikler.push(`"${kalem.aciklama}": ${kalemKodu.neden}`);
        if (vergiler) eksikler.push(`"${kalem.aciklama}": faize BSMV / KKDF istendiği kayıtlı; BSMV oranı seçilmediği için yazılamadı`);
        if (oranCizelgeli) eksikler.push(`"${kalem.aciklama}": dönemlere göre değişen oran kayıtlı; UYAP yapısında yeri açıklanmamış, tek oran yazılmadı`);
        if (dovizli) eksikler.push(`"${kalem.aciklama}": döviz alacağının hangi günün kuruyla istendiği UYAP yapısında açıklanmamış`);
        return { ...kalem, kalemKodu: kalemKodu.ok ? kalemKodu.kod : null };
      }),
      ilam: ilamli ? await this.getIlamFromCase(caseId, tenantId) : undefined,
      eksikler,
    };
  }

  // ==================== DÖNÜŞÜM ====================

  private clientToTaraf(client: any, rol: UyapRol | null): UyapCheckTaraf {
    // Gerçek kişi müvekkil güncel kayıtta PERSON, eski kayıtta INDIVIDUAL türündedir (UyapCaseMapperService ile aynı kural).
    // Kimlik etkin türden okunur (K-EK-20): kişi bloğu yalnız TCKN, kurum bloğu yalnız VKN yazar.
    const isIndividual = client?.type === 'PERSON' || client?.type === 'INDIVIDUAL';
    
    return {
      rol,
      kisiKurumTipi: isIndividual ? '1' : '2',
      kisi: isIndividual ? {
        tcKimlikNo: client?.tckn,
        ad: client?.firstName || client?.displayName?.split(' ')[0] || '',
        soyad: client?.lastName || client?.displayName?.split(' ').slice(1).join(' ') || '',
      } : undefined,
      kurum: !isIndividual ? {
        vergiNo: client?.vkn,
        mersisNo: client?.mersisNo,
        unvan: client?.displayName || '',
      } : undefined,
      // C2-I08 E2: doğrudan flat okuma kaldırıldı — kanonik resolveClientAddress
      // (yapısal ClientAddress varsa o kazanır; yoksa legacy flat'a açıkça düşer).
      adres: (() => {
        const resolved = resolveClientAddress({
          address: client?.address,
          city: client?.city,
          district: client?.district,
          region: client?.region,
          postalCode: client?.postalCode,
          addresses: client?.addresses,
        });
        return resolved.line ? { adres: resolved.line, il: resolved.city || undefined, ilce: resolved.district || undefined } : undefined;
      })(),
      iban: client?.iban,
      telefon: client?.phone,
      eposta: client?.email,
    };
  }

  private debtorToTaraf(debtor: any, selection: { selectedAddress?: any; selectedAddressSource?: string | null }, rol: UyapRol | null): UyapCheckTaraf {
    const isIndividual = debtor?.type === 'INDIVIDUAL';
    const addr = effectiveDebtorAddress<any>(selection, debtor?.debtorAddresses).address;
    
    return {
      rol,
      kisiKurumTipi: isIndividual ? '1' : '2',
      kisi: isIndividual ? {
        tcKimlikNo: debtor?.tckn,
        ad: debtor?.firstName || debtor?.displayName?.split(' ')[0] || '',
        soyad: debtor?.lastName || debtor?.displayName?.split(' ').slice(1).join(' ') || '',
        babaAdi: debtor?.fatherName,
        anaAdi: debtor?.motherName,
        dogumTarihi: toISO(debtor?.birthDate) ?? undefined,
        dogumYeri: debtor?.birthPlace,
      } : undefined,
      kurum: !isIndividual ? {
        vergiNo: debtor?.vkn,
        mersisNo: debtor?.mersisNo,
        unvan: debtor?.displayName || '',
        ticariSicilNo: debtor?.tradeRegisterNo,
      } : undefined,
      adres: this.debtorAddress(addr, debtor),
      telefon: debtor?.phone,
    };
  }

  private debtorAddress(addr: any, debtor: any): UyapCheckAdres | undefined {
    const adres = addr?.fullAddress || addr?.street || (addr ? debtor?.address : '');
    return adres ? { adres, il: addr.city || undefined, ilce: addr.district || undefined, postaKodu: addr.postalCode || undefined } : undefined;
  }

  /** Tanınmayan para birimi Türk lirası sayılmaz: çıktı nedeniyle durur. */
  private paraKoduOf(currency: string | null | undefined): UyapParaKodu {
    const result = uyapParaKodu(currency);
    if (!result.ok) throw new BadRequestException({ code: 'UYAP_PARA_BIRIMI_KODU_YOK', message: `${result.neden}. Başka para birimi yazılmaz; UYAP dosyası oluşturulmadı.` });
    return result.kod;
  }

  private buildAlacakKalemleri(caseRecord: any, interestStartOf?: FilingInterestStart): KalemKaydi[] {
    const kalemleri: KalemKaydi[] = [];

    // ClaimItems'dan: takip talebine giren kalemler, talep tutarıyla (iptal / feragat edilen kalem yazılmaz)
    const recorded = caseRecord.claimItems || [];
    for (const ci of recorded.filter(isTemplateEligibleClaimItem)) {
      const faiz = this.projectClaimItemInterest(ci, interestStartOf);
      kalemleri.push({
        itemType: ci.itemType,
        kaynak: (caseRecord.dues ?? []).find((due: any) => due.id === dueSyncSourceDueId(ci.metadata))?.type,
        aciklama: describeWithInterestPeriod(ci.description || 'Alacak', ci.itemType, ci, filingDayOf(caseRecord.caseDate ?? caseRecord.startDate)),
        tutar: Number(ci.demandedAmount ?? ci.amount) || 0,
        paraKodu: this.paraKoduOf(ci.currency),
        belgeId: ci.instrumentId || undefined,
        dovizli: ci.currency !== 'TRY',
        vergiler: Boolean(ci.hasBsmv || ci.hasKkdf),
        oranCizelgeli: ci.interestRateSchedule != null,
        faiz,
      });
    }

    // Eğer alacak kalemi yoksa, principalAmount'tan oluştur
    if (recorded.length === 0 && caseRecord.principalAmount) {
      if (caseRecord.interestType || caseRecord.interestRate) {
        throw this.projectionFailure({
          ok: false,
          status: 'INVALID_INTEREST_STATE',
          claimItemId: `case:${caseRecord.id ?? 'unknown'}`,
          canonicalCode: null,
          legacyInterestType: caseRecord.interestType ?? null,
          requiredContext: [],
          detail: 'INTEREST_AUTHORITY_MISSING',
        });
      }
      kalemleri.push({
        itemType: 'PRINCIPAL',
        aciklama: 'Asıl Alacak',
        tutar: Number(caseRecord.principalAmount),
        paraKodu: this.paraKoduOf(caseRecord.currency),
        dovizli: caseRecord.currency !== 'TRY',
        vergiler: false,
        oranCizelgeli: false,
      });
    }

    return kalemleri;
  }

  /** S19: bu XML ile takip talebi farklı faiz isterse çıktı durur; hangisinin doğru olduğu seçilmez. */
  private async assertInterestMatchesTakipTalebi(caseRecord: any, tenantId: string, interestStartOf: FilingInterestStart, actorUserId?: string): Promise<void> {
    if (!this.templateEngine) throw new BadRequestException('Takip talebi ile faiz karşılaştırması yapılamadı; UYAP dosyası oluşturulmadı.');
    const claim = await this.templateEngine.getTakipTalebiInterestClaim(caseRecord.id, tenantId, actorUserId);
    if (claim.outsideItems) throw interestOutsideError();
    if (claim.undecided?.length) throw interestUndecidedError(claim.undecided); // soru 69-A
    if (claim.demanded && claim.rate === null && !hasItemDemands(claim)) throw interestRateUnverifiedError(); // soru 6-A
    assertInterestCodesVerified(claim.unverifiedCodes ?? []); // soru 22-A
    // Takip kuruyla çevrilen alacakta takip talebi Türk Lirası faizini yazar; döviz satırıyla ham karşılaştırma olmayan bir fark söylerdi
    const filingDay = filingDayOf(caseRecord.caseDate ?? caseRecord.startDate);
    const lines = writtenXmlLines(caseRecord, interestStartOf);
    const differences = compareInterestClaims(claim, claim.onTlEquivalent ? await comparableLines(this.rateProvider, tenantId, caseRecord, filingDay, lines, true) : await withScheduleRates(this.rateProvider, tenantId, filingDay, lines));
    const { farklar, engel } = await this.templateEngine.settleTakipUyap(caseRecord.id, tenantId, claim); // soru 23-A: fark kaydedilir, iki belge birlikte durur
    if (differences.length > 0) {
      // Dışa aktarım satırlarındaki fark da söylenir; kullanıcı yalnız bu biçimin farkını düzeltip yeniden durmasın
      const all = [...differences, ...farklar.filter((d) => !differences.some((o) => o.alan === d.alan && o.takipTalebi === d.takipTalebi && o.uyap === d.uyap))];
      throw new BadRequestException({ code: 'UYAP_TAKIP_TALEBI_FAIZ_FARKI', message: interestDifferenceMessage(all), farklar: all });
    }
    if (engel) throw new BadRequestException({ code: engel.code, message: engel.message, farklar });
    if (claim.awaitsSplitSentence) throw new BadRequestException({ ...claim.awaitsSplitSentence }); // soru 53-A
    assertClaimFullyWritten(claim.unwrittenClaim);
  }

  private projectClaimItemInterest(claimItem: any, interestStartOf?: FilingInterestStart): UyapCheckFaiz | undefined {
    if (isAccruedInterestPeriod({ ...claimItem, type: claimItem.itemType })) return undefined;
    // Talepte istenen başlangıç takip talebinin kuralındandır; dayanağı takip tarihi olan kalemde gün takip günüdür
    const interestStart = interestStartOf?.(claimItem) ?? claimItem.interestStartDate ?? null;
    const result = resolveDormantNumericInterestProjection({
      claimItemId: claimItem.id,
      interestAccrualStatus: claimItem.interestAccrualStatus,
      interestTypeCode: claimItem.interestTypeCode ?? null,
      legacyInterestType: claimItem.interestType ?? null,
      interestRate: claimItem.interestRate ?? null,
      interestStartDate: interestStart,
      interestStartDateProvenance: claimItem.interestStartDateProvenance ?? null,
    });

    if (!result.ok) {
      throw this.projectionFailure(result);
    }
    if (result.status === 'NO_INTEREST') {
      return undefined;
    }

    return {
      faizTipKod: result.faizTipKod,
      baslangicTarihi: result.interestStartDate,
      // Süresi sınırlı istenen faiz süresiz yazılmaz (hesap motoru da bu günde durur)
      bitisTarihi: toISO(claimItem.interestEndDate) ?? undefined,
    };
  }

  private projectionFailure(
    result: Extract<NumericInterestProjectionAdapterResult, { ok: false }>,
  ): BadRequestException {
    return new BadRequestException({
      error: 'UYAP_NUMERIC_INTEREST_PROJECTION_FAILED',
      message: 'Bir alacak kaleminin faiz bilgisi (tür, oran, başlangıç günü ya da dayanağı) UYAP biçimine eksiksiz yazılamıyor. Faiz isteği düşeceği için dosya oluşturulmadı; alacak kaleminin faiz bilgisini tamamlayın. ' + UYAP_FILE_NOT_AVAILABLE_MESSAGE,
      claimItemId: result.claimItemId,
      canonicalCode: result.canonicalCode,
      legacyInterestType: result.legacyInterestType,
      projectionStatus: result.status,
      reason: result.detail,
    });
  }

  private instrumentToBelge(row: CaseInstrument): UyapCheckBelge {
    const day = (value: Date | null) => toISO(value) ?? undefined;
    return {
      belgeId: row.id,
      tur: row.instrumentType === 'CEK' ? 'cek' : row.instrumentType === 'POLICE' ? 'police' : 'senet',
      seriNo: row.serialNo || undefined,
      tutar: Number(row.amount) || 0,
      paraKodu: this.paraKoduOf(row.currency),
      duzenlemeTarihi: day(row.issueDate),
      vadeTarihi: day(row.maturityDate),
      ibrazTarihi: day(documentedPresentmentDate(row)),
      bankaAdi: row.bankName || undefined,
      subeAdi: row.bankBranch || undefined,
    };
  }

  private async getIlamFromCase(caseId: string, tenantId: string): Promise<UyapCheckIlam | undefined> {
    const judgment = await this.prisma.caseJudgment.findFirst({ where: { caseId, tenantId } });
    if (!judgment) return undefined;

    return {
      mahkemeAdi: judgment.courtName || '',
      esasNo: judgment.caseNo || '',
      kararNo: judgment.decisionNo || '',
      kararTarihi: toISO(judgment.decisionDate) ?? undefined,
      kesinlesmeTarihi: toISO(judgment.finalizationDate) ?? undefined,
      ozet: judgment.judgmentSummary || undefined,
    };
  }

  // ==================== VALIDATION ====================

  /**
   * Yerel yapısal ön-kontrol (LOCAL_STRUCTURAL_PRECHECK).
   * DİKKAT: Bu resmî UYAP DTD doğrulaması DEĞİLDİR (officialDtdValidated=false). Yalnız üretilen
   * legacy XML'de birkaç zorunlu element/attribute'un string düzeyinde bulunup bulunmadığını
   * kontrol eder; resmî exchange.dtd sözleşmesine uygunluğu KANITLAMAZ.
   */
  validateXml(xml: string): {
    isValid: boolean;
    errors: string[];
    validationMode: 'LOCAL_STRUCTURAL_PRECHECK';
    officialDtdValidated: false;
  } {
    const errors: string[] = [];
    
    if (!xml.includes('<exchangeData')) {
      errors.push('Kök element <exchangeData> bulunamadı');
    }
    if (!xml.includes('<dosyalar>')) {
      errors.push('<dosyalar> elementi zorunludur');
    }
    if (!xml.includes('<dosya')) {
      errors.push('<dosya> elementi zorunludur');
    }
    if (!xml.includes('<taraf')) {
      errors.push('En az bir <taraf> elementi zorunludur');
    }
    if (!xml.includes('<alacakKalemi')) {
      errors.push('En az bir <alacakKalemi> elementi zorunludur');
    }

    // Attribute kontrolü
    if (!xml.includes('dosyaTipi=')) {
      errors.push('dosya elementi dosyaTipi attribute içermeli');
    }
    if (!xml.includes('takipTuru=')) {
      errors.push('dosya elementi takipTuru attribute içermeli');
    }
    if (!xml.includes('mahiyetKodu=')) {
      errors.push('dosya elementi mahiyetKodu attribute içermeli');
    }

    return {
      isValid: errors.length === 0,
      errors,
      validationMode: 'LOCAL_STRUCTURAL_PRECHECK',
      officialDtdValidated: false,
    };
  }
}

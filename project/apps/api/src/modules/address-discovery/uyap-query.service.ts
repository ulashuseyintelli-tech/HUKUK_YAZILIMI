import { Injectable, Logger, NotFoundException, BadRequestException, ConflictException, Optional, Inject } from '@nestjs/common';
import { AddressSource, Prisma } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import { AddressNotice, inResponseTransaction, recordInstitutionAddress, UNKNOWN_CITY } from '../debtor/institution-address';
import { responseSubjectNotice, uyapResponseSubject } from './address-response-subject';
import { confirmedRegistryRows } from '../owner-confirmation/legal-review';
import { applyRegistryEvidence, readRegistryEvidence, registryEvidenceNotice, uyapRegistryRow } from './registry-evidence';
import {
  CreateUyapQueryDto,
  UpdateUyapQueryResponseDto,
  AddressFromQueryDto,
  UyapQueryType,
  UYAP_QUERY_CODES,
  QUERY_HIERARCHY,
} from './dto/uyap-query.dto';
import { CasePolicyEngine } from '../policy-engine/case-policy-engine.service';
import { ActionCode } from '../policy-engine/types/action-code.enum';
import { GateWarning } from '../policy-engine/types/policy-decision.interface';
import { CaseDebtorLifecycleGuardService } from '../case-debtor-lifecycle-guard/case-debtor-lifecycle-guard.service';

/** Bir türün son sorgusu: listede ilk sırada, yenilemede tek geçerli dayanak. */
const LATEST_FIRST = [{ requestedAt: 'desc' }, { id: 'desc' }] satisfies Prisma.UyapQueryOrderByWithRelationInput[];

@Injectable()
export class UyapQueryService {
  private readonly logger = new Logger(UyapQueryService.name);

  constructor(
    private prisma: PrismaService,
    private caseDebtorLifecycleGuard: CaseDebtorLifecycleGuardService,
    // ASSIGN: UYAP_QUERY soft-warning (advisory). @Optional → CPE inject edilemezse
    // fail-open (uyarı yok, sorgu akışı bozulmaz) — uyap.service/stage-trigger deseni.
    @Optional() @Inject(CasePolicyEngine) private readonly cpe?: CasePolicyEngine,
  ) {}

  /**
   * UYAP_QUERY policy gate'ini ADVISORY değerlendirir — ASLA bloklamaz.
   * UYAP geçici kesintisinde (system.uyap_available=false) SOFT uyarı (GateWarning[]) döner.
   * CPE inject edilmemişse ya da hata verirse → [] (fail-open), sorgu akışı bozulmaz.
   *
   * @remarks Çağrıldığı yerler:
   * - UyapQueryService.createQuery() → POST /address-discovery/uyap-query
   */
  private async getUyapQueryWarnings(
    tenantId: string,
    caseId: string,
    debtorId: string,
    userId: string,
  ): Promise<GateWarning[]> {
    if (!this.cpe) return [];
    try {
      const decision = await this.cpe.canPerformAction(tenantId, caseId, ActionCode.UYAP_QUERY, {
        debtorId,
        userId,
      });
      return decision.warnings ?? [];
    } catch (error) {
      this.logger.warn(
        `UYAP_QUERY policy uyarısı alınamadı (fail-open): ${(error as Error)?.message ?? error}`,
      );
      return [];
    }
  }

  /**
   * UYAP sorgusu oluştur
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - AddressDiscoveryController.createUyapQuery() → POST /address-discovery/uyap-query (UYAP sorgusu oluşturma)
  /// </remarks>
  async createQuery(tenantId: string, userId: string, dto: CreateUyapQueryDto) {
    await this.caseDebtorLifecycleGuard.assertActiveByCaseDebtorId(tenantId, dto.caseDebtorId);

    // CaseDebtor'u doğrula
    const caseDebtor = await this.prisma.caseDebtor.findFirst({
      where: { id: dto.caseDebtorId },
      include: {
        case: { select: { tenantId: true, fileNumber: true } },
        debtor: { select: { id: true, name: true, identityNo: true, type: true } },
      },
    });

    if (!caseDebtor || caseDebtor.case.tenantId !== tenantId) {
      throw new NotFoundException('Borçlu bulunamadı');
    }

    const queryCode = UYAP_QUERY_CODES[dto.queryType];
    // Kiracı sınırı: başka büronun satırı (aynı caseDebtorId'yi gösterse bile) bu büronun sorgusunu engelleyemez ve yenilenemez.
    const sameType = { tenantId, caseDebtorId: dto.caseDebtorId, queryType: dto.queryType };

    const query = await this.prisma.$transaction(async (tx) => {
      // Aynı dosya borçlusunun sorgu açılışları sıraya girer: çift tıklama tek kayıt açar (ADR-2).
      await tx.$queryRaw`SELECT "id" FROM "CaseDebtor" WHERE "id" = ${dto.caseDebtorId} FOR NO KEY UPDATE`;

      if (await tx.uyapQuery.findFirst({ where: { ...sameType, status: 'PENDING' }, select: { id: true } })) {
        throw new BadRequestException('Bu sorgu türü zaten beklemede. Sonucu kaydedilmeden yeni sorgu açılamaz.');
      }
      if (dto.renewsQueryId !== undefined) {
        const last = await tx.uyapQuery.findFirst({ where: sameType, orderBy: LATEST_FIRST, select: { id: true } });
        if (last?.id !== dto.renewsQueryId) {
          throw new ConflictException('Yenilenmek istenen sorgu bu türün son sorgusu değil. Listeyi yenileyip yeniden deneyin.');
        }
      } else if (await tx.uyapQuery.findFirst({ where: { ...sameType, status: 'COMPLETED' }, select: { id: true } })) {
        throw new BadRequestException('Bu sorgu türü zaten tamamlanmış. Güncel sonuç gerekiyorsa sorgu listesinden yenileyin.');
      }

      return tx.uyapQuery.create({
        data: { ...sameType, queryCode, status: 'PENDING', requestedBy: userId, renewsQueryId: dto.renewsQueryId },
        include: {
          caseDebtor: {
            include: {
              debtor: { select: { id: true, name: true } },
              case: { select: { id: true, fileNumber: true } },
            },
          },
        },
      });
    });

    // ASSIGN: UYAP_QUERY policy gate'i ADVISORY → UYAP kesintisinde SOFT uyarı (asla
    // bloklamaz; query yukarıda zaten oluştu). Frontend `warnings`'i opsiyonel okur.
    const warnings = await this.getUyapQueryWarnings(
      tenantId,
      caseDebtor.caseId,
      caseDebtor.debtor.id,
      userId,
    );

    this.logger.log(
      `UYAP sorgusu oluşturuldu: ${queryCode} - ${caseDebtor.debtor.name} (${caseDebtor.case.fileNumber})`
    );

    return { ...query, warnings };
  }

  /**
   * Sorgu sonucunu kaydet (manuel giriş)
   */
  async recordQueryResponse(
    tenantId: string,
    queryId: string,
    dto: UpdateUyapQueryResponseDto,
    userId?: string,
  ) {
    const query = await this.prisma.uyapQuery.findFirst({
      where: { id: queryId, tenantId },
      include: { caseDebtor: { select: { debtorId: true, debtor: { select: { type: true } } } } },
    });

    if (!query) {
      throw new NotFoundException('Sorgu bulunamadı');
    }

    if (query.status !== 'PENDING') {
      throw new BadRequestException('Bu sorgu zaten sonuçlandırılmış');
    }

    // Adres doğrulanmış yazılır; dayanağı yalnız tamamlanmış yanıttır (2-C, Y-30). Durum yazılmadan önce reddedilir.
    if (dto.status !== 'COMPLETED' && dto.addresses?.length) {
      throw new BadRequestException('Adres yalnız tamamlanmış (COMPLETED) sorgu yanıtıyla kaydedilebilir');
    }

    // Kaynak sistem ve sorgu tarihi yalnız nüfus adres yanıtında anlam taşır (soru 24-B); yanıtla birlikte saklanır.
    const row = dto.status === 'COMPLETED' ? uyapRegistryRow(query.queryType, query.caseDebtor.debtor?.type) : undefined;
    const evidence = row && readRegistryEvidence(dto);

    // Durum ve adresler tek işlemdir; yalnız hâlâ bekleyen sorgu sonuçlanır.
    const recorded = await inResponseTransaction(this.prisma, query.caseDebtor.debtorId, async (tx) => {
      const { count } = await tx.uyapQuery.updateMany({
        where: { id: queryId, tenantId, status: 'PENDING' },
        data: {
          status: dto.status,
          respondedAt: new Date(),
          response: evidence ? { ...(dto.response ? { yanit: dto.response } : {}), ...evidence } : dto.response || null,
          errorMessage: dto.errorMessage,
          addressesFound: dto.addresses?.length || 0,
        },
      });
      if (!count) throw new BadRequestException('Bu sorgu zaten sonuçlandırılmış');

      // Doğrulanmayan adresin nedeni yanıtla döner.
      const { addressNotices, reported } = dto.addresses?.length
        ? await this.writeQueryAddresses(tx, tenantId, queryId, dto.addresses)
        : { addressNotices: [], reported: [] };
      const registryDecision = row && reported.length
        ? await applyRegistryEvidence(tx, { row, evidence, requestedAt: query.requestedAt, addresses: reported, tenantId, actorUserId: userId })
        : undefined;
      const updated = await tx.uyapQuery.findUniqueOrThrow({
        where: { id: queryId },
        include: { caseDebtor: { include: { debtor: { select: { id: true, name: true } } } } },
      });
      return { ...updated, addressNotices, ...(registryDecision && { registryDecision }) };
    });

    this.logger.log(
      `UYAP sorgu sonucu kaydedildi: ${query.queryCode} - ${dto.status} (${dto.addresses?.length || 0} adres)`
    );

    return recorded;
  }

  /**
   * Sorgudan gelen adresleri DebtorAddress'e ekle. `addresses`: bu yanıtla açılan ya da doğrulanan satırlar; `addressNotices`:
   * doğrulanmamış kalan her adresin nedeni.
   */
  async processQueryAddresses(
    tenantId: string,
    queryId: string,
    addresses: AddressFromQueryDto[]
  ) {
    const query = await this.prisma.uyapQuery.findFirst({
      where: { id: queryId, tenantId },
      select: { caseDebtor: { select: { debtorId: true } } },
    });
    if (!query) throw new NotFoundException('Sorgu bulunamadı');
    return inResponseTransaction(this.prisma, query.caseDebtor.debtorId, async (tx) => {
      const { addresses: recorded, addressNotices } = await this.writeQueryAddresses(tx, tenantId, queryId, addresses);
      return { addresses: recorded, addressNotices };
    });
  }

  private async writeQueryAddresses(tx: Prisma.TransactionClient, tenantId: string, queryId: string, addresses: AddressFromQueryDto[]) {
    const query = await tx.uyapQuery.findFirst({
      where: { id: queryId, tenantId },
      include: {
        caseDebtor: {
          include: { debtor: { select: { id: true, type: true } } },
        },
      },
    });

    if (!query) {
      throw new NotFoundException('Sorgu bulunamadı');
    }

    // Yanıtsız, başarısız ya da sonuçsuz sorgu adres doğrulamasının dayanağı olamaz (2-C, Y-30).
    if (query.status !== 'COMPLETED') {
      throw new BadRequestException('Adresler yalnız yanıtı tamamlanmış (COMPLETED) sorgudan işlenebilir');
    }

    const debtorId = query.caseDebtor.debtor.id;
    const addressSource = this.getAddressSourceFromQueryType(query.queryType as UyapQueryType);

    const subject = uyapResponseSubject(query.queryType, query.caseDebtor.debtor.type);

    const recordedAddresses = [];
    const addressNotices: AddressNotice[] = [];
    const reported: { addressId: string; street: string; city: string; district?: string }[] = [];

    for (const addr of addresses) {
      const text = { street: addr.street || addr.fullAddress.substring(0, 200), city: addr.city || UNKNOWN_CITY, district: addr.district };
      // Idempotent: aynı metinli satır varsa yenisi açılmaz. Yalnız borçlunun kendi adresini bildiren yanıt doğrular.
      const { address, recorded, notice } = await recordInstitutionAddress(tx, {
        tenantId,
        debtorId,
        fullText: addr.fullAddress,
        ...text,
        postalCode: addr.postalCode,
        source: addressSource,
        verifiedSource: `UYAP ${query.queryCode} - ${queryId}`,
        notDebtorAddress: subject.kind === 'DEBTOR' ? undefined : subject.about,
      }, query.respondedAt);
      if (notice) addressNotices.push(notice);
      reported.push({ addressId: address.id, ...text });

      if (!recorded) {
        this.logger.log(`Adres zaten mevcut, atlanıyor: ${addr.fullAddress.substring(0, 50)}...`);
        continue;
      }

      recordedAddresses.push(address);
    }

    // Yanıttaki adres sayısı; aynı adreslerin yeniden işlenmesi sayıyı düşürmez (R03D-09).
    if (addresses.length > query.addressesFound) {
      await tx.uyapQuery.update({ where: { id: queryId }, data: { addressesFound: addresses.length } });
    }

    this.logger.log(`${recordedAddresses.length} adres kurum yanıtıyla kaydedildi (UYAP ${query.queryCode})`);

    return { addresses: recordedAddresses, addressNotices, reported };
  }

  /**
   * Borçlu için sorguları getir
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - AddressDiscoveryController.getUyapQueries() → GET /address-discovery/uyap-query/debtor/:caseDebtorId (UYAP sorgu geçmişi)
  /// </remarks>
  async getQueriesForDebtor(tenantId: string, caseDebtorId: string) {
    const queries = await this.prisma.uyapQuery.findMany({
      where: { tenantId, caseDebtorId },
      include: {
        requestedByUser: { select: { name: true, surname: true } },
        caseDebtor: { select: { lifecycleStatus: true, debtor: { select: { type: true } } } },
      },
      orderBy: LATEST_FIRST,
    });

    const confirmed = await confirmedRegistryRows(this.prisma, tenantId);
    return queries.map((query: any) => ({
      ...query,
      // Türün son sorgusu sonuçlandıysa yenilenebilir (createQuery ile aynı kural)
      canRenew: query.status !== 'PENDING' && queries.find((q) => q.queryType === query.queryType) === query,
      caseDebtorLifecycleStatus: query.caseDebtor?.lifecycleStatus,
      caseDebtorLifecycleLabel: query.caseDebtor?.lifecycleStatus,
      addressNotice: responseSubjectNotice(uyapResponseSubject(query.queryType, query.caseDebtor?.debtor?.type)),
      registryEvidence: registryEvidenceNotice(confirmed, uyapRegistryRow(query.queryType, query.caseDebtor?.debtor?.type)),
    }));
  }

  /**
   * Tek bir sorguyu getir
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - AddressDiscoveryController.getUyapQuery() → GET /address-discovery/uyap-query/:queryId (UYAP sorgu detayı)
  /// </remarks>
  async getQuery(tenantId: string, queryId: string) {
    const query = await this.prisma.uyapQuery.findFirst({
      where: { id: queryId, tenantId },
      include: {
        caseDebtor: {
          include: {
            debtor: { select: { id: true, name: true, identityNo: true } },
            case: { select: { id: true, fileNumber: true } },
          },
        },
        requestedByUser: { select: { name: true, surname: true } },
      },
    });

    if (!query) {
      throw new NotFoundException('Sorgu bulunamadı');
    }

    return {
      ...query,
      caseDebtorLifecycleStatus: query.caseDebtor?.lifecycleStatus,
      caseDebtorLifecycleLabel: query.caseDebtor?.lifecycleStatus,
    };
  }

  /**
   * Önerilen sorguları getir (henüz yapılmamış)
   *
   * NOT (ASSIGN [S], ERTELENDİ — ayrı PR/karar): Bu uç UYAP-kesinti SOFT uyarısını TAŞIMAZ.
   * Dönüş bare array (`UyapQuerySuggestion[]`); frontend (UyapQueryList/UyapQueryModal) `.map`
   * ile array olarak tüketir → `warnings` eklemek `{suggestions,warnings}` wrap'i gerektirir =
   * response-shape + frontend-contract KIRILIR. Outage uyarısı şimdilik yalnız createQuery'de
   * yüzeyleniyor; öneri-akışına uyarı frontend contract değişikliği gerektirir (ayrı PR).
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - AddressDiscoveryController.getSuggestedUyapQueries() → GET /address-discovery/uyap-query/debtor/:caseDebtorId/suggestions
  /// Kiracı sınırı (09.11.2026): dosya borçlusu yalnız çağıranın bürosundaki dosyadan okunur (CaseDebtor'da tenantId yok →
  /// kiracı bağlı dosyadan); yapılmış sorgular yalnız çağıranın bürosunun satırlarıdır. Başka büronun ya da var olmayan dosya
  /// borçlusu AYNI 404'ü alır (tür / sorgu geçmişi çıkarılamaz). Kiracı bağlamı yoksa fail-closed (Prisma `undefined` süzgeci düşürür).
  /// </remarks>
  async getSuggestedQueries(tenantId: string, caseDebtorId: string) {
    if (typeof tenantId !== 'string' || !tenantId || typeof caseDebtorId !== 'string' || !caseDebtorId) {
      throw new NotFoundException('Borçlu bulunamadı');
    }
    // Borçlu tipini al
    const caseDebtor = await this.prisma.caseDebtor.findFirst({
      where: { id: caseDebtorId, case: { tenantId } },
      include: { debtor: { select: { type: true } } },
    });

    if (!caseDebtor) {
      throw new NotFoundException('Borçlu bulunamadı');
    }

    const isCompany = caseDebtor.debtor.type === 'COMPANY' || 
                      caseDebtor.debtor.type === 'PUBLIC_INSTITUTION';

    // Yapılmış sorguları al
    const completedQueries = await this.prisma.uyapQuery.findMany({
      where: { tenantId, caseDebtorId, status: { in: ['PENDING', 'COMPLETED'] } },
      select: { queryType: true },
    });

    const completedTypes = completedQueries.map(q => q.queryType);

    // Önerilen sorguları filtrele
    const suggestions = QUERY_HIERARCHY
      .filter(q => {
        // Borçlu tipine uygun mu?
        if (isCompany && !q.forCompany) return false;
        if (!isCompany && !q.forIndividual) return false;
        // Zaten yapılmış mı?
        if (completedTypes.includes(q.type)) return false;
        return true;
      })
      .map(q => ({
        queryType: q.type,
        queryCode: q.code,
        name: q.name,
        priority: q.priority,
      }));

    return suggestions;
  }

  /**
   * Sorgu tipine göre AddressSource enum değeri
   */
  private getAddressSourceFromQueryType(queryType: UyapQueryType): AddressSource {
    const mapping: Record<UyapQueryType, AddressSource> = {
      [UyapQueryType.NUFUS_ADRES]: 'UYAP_AA',
      [UyapQueryType.SGK]: 'UYAP_AB',
      [UyapQueryType.TICARET_ODASI]: 'UYAP_AF',
      [UyapQueryType.VERGI_DAIRESI]: 'UYAP_AJ',
      [UyapQueryType.GSM]: 'UYAP_AR',
      [UyapQueryType.GUMRUK]: 'UYAP',
      [UyapQueryType.ORTAKLAR]: 'UYAP',
      [UyapQueryType.AILE]: 'UYAP',
      [UyapQueryType.ORTAK_DETAY]: 'UYAP',
    };
    return mapping[queryType];
  }

  /**
   * Sorgu kodu için bilgi getir
   */
  getQueryInfo(queryCode: string) {
    return QUERY_HIERARCHY.find(q => q.code === queryCode);
  }

  /**
   * Tüm sorgu tiplerini getir
   */
  getAllQueryTypes() {
    return QUERY_HIERARCHY.map(q => ({
      type: q.type,
      code: q.code,
      name: q.name,
      forIndividual: q.forIndividual,
      forCompany: q.forCompany,
    }));
  }
}

import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { AddressResearch, AddressResearchStatus, DebtorType, Prisma } from '@prisma/client';
import type { ClientWorkspaceCommandActor } from '../client/client-workspace-command-authority';
import { presentInfoRequest } from './client-info-request-redaction';
import { ClientInfoRequestService } from './client-info-request.service';
import { CrossFileService } from './cross-file.service';
import { CaseDebtorLifecycleGuardService } from '../case-debtor-lifecycle-guard/case-debtor-lifecycle-guard.service';
import { attemptsInForce } from '../debtor/service-status-history';

/**
 * UYAP Sorgu Hiyerarşisi
 */
const QUERY_HIERARCHY = [
  { code: 'AA', type: 'NUFUS_ADRES', name: 'MERNİS', priority: 1 },
  { code: 'AB', type: 'SGK', name: 'SGK İşyeri', priority: 2 },
  { code: 'AF', type: 'TICARET_ODASI', name: 'Ticaret Odası', priority: 3 },
  { code: 'AJ', type: 'VERGI_DAIRESI', name: 'Vergi Dairesi', priority: 4 },
  { code: 'AR', type: 'GSM', name: 'GSM Operatörleri', priority: 5 },
  { code: 'AL', type: 'GUMRUK', name: 'Gümrük', priority: 6 },
  { code: 'AH', type: 'ORTAKLAR', name: 'Şirket Ortakları', priority: 7 },
  { code: 'AN', type: 'AILE', name: 'Aile Üyeleri', priority: 8 },
  { code: 'AP', type: 'ORTAK_DETAY', name: 'Ortak Detayları', priority: 9 },
];

// Gerçek kişi için öncelikli sorgular
const INDIVIDUAL_QUERIES = ['AA', 'AB', 'AR', 'AN'];

// Tüzel kişi için öncelikli sorgular
const COMPANY_QUERIES = ['AF', 'AJ', 'AB', 'AH', 'AP'];

export interface ResearchSuggestion {
  action: string;
  actionCode?: string;
  priority: number;
  reason: string;
  description: string;
}

export interface ResearchTimelineItem {
  date: Date;
  type: 'CLIENT_INFO' | 'UYAP_QUERY' | 'INSTITUTION_LETTER' | 'CROSS_FILE' | 'STATUS_CHANGE';
  title: string;
  description?: string;
  status?: string;
  metadata?: any;
  caseDebtorLifecycleStatus?: 'ACTIVE' | 'PASSIVE';
  caseDebtorLifecycleLabel?: string;
}

/** Satırı açılmamış araştırmanın okunan hâli: şemadaki varsayılan değerler, kimlik ve tarih yok. */
const notStartedResearch = (tenantId: string, caseDebtorId: string) => ({
  id: null, tenantId, caseDebtorId, status: AddressResearchStatus.NOT_STARTED,
  clientInfoRequested: false, uyapQueriesCompleted: false, crossFileChecked: false, institutionLettersSent: false,
  totalAddressesFound: 0, failedNotifications: 0,
  startedAt: null, completedAt: null, lastSuggestion: null, lastSuggestionAt: null, createdAt: null, updatedAt: null,
});

@Injectable()
export class AddressDiscoveryService {
  private readonly logger = new Logger(AddressDiscoveryService.name);

  constructor(
    private prisma: PrismaService,
    private clientInfoRequestService: ClientInfoRequestService,
    private crossFileService: CrossFileService,
    private caseDebtorLifecycleGuard: CaseDebtorLifecycleGuardService,
  ) {}

  /**
   * Araştırma durumunu getir veya oluştur
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - AddressDiscoveryService.startResearch() → POST /address-discovery/research/:caseDebtorId/start (research start)
  /// - AddressDiscoveryService.updateResearchStatus() → internal research progress update
  /// - AddressDiscoveryService.completeResearch() → PUT /address-discovery/research/:caseDebtorId/complete (historical closure)
  /// - AddressDiscoveryService.markAsExhausted() → PUT /address-discovery/research/:caseDebtorId/exhausted (historical closure)
  /// </remarks>
  async getOrCreateResearch(tenantId: string, caseDebtorId: string) {
    let research = await this.findResearchForTenant(tenantId, caseDebtorId);

    if (!research) {
      await this.caseDebtorLifecycleGuard.assertActiveByCaseDebtorId(tenantId, caseDebtorId);

      research = await this.prisma.addressResearch.create({
        data: {
          tenantId,
          caseDebtorId,
          status: 'NOT_STARTED',
        },
      }).catch(async (error: unknown) => {
        // Y-21: aynı anda gelen ilk istek satırı önce açtı → onun satırı okunur; başka hata olduğu gibi yayılır.
        const opened = (error as { code?: string } | null)?.code === 'P2002' ? await this.findResearchForTenant(tenantId, caseDebtorId) : null;
        if (!opened) throw error;
        return opened;
      });
    }

    return research;
  }

  /**
   * Araştırma durumunu getir (detaylı)
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - AddressDiscoveryController.getResearchStatus() → GET /address-discovery/research/:caseDebtorId (research status card)
  /// - AddressDiscoveryService.suggestNextAction() → GET /address-discovery/research/:caseDebtorId/suggestions (suggestion calculation)
  /// </remarks>
  async getResearchStatus(tenantId: string, caseDebtorId: string, caseFilter?: Prisma.CaseWhereInput) {
    // Y-3 (FINAL R04): okuma satır açmaz. Kayıt yoksa başlamamış araştırma döner; pasif / olmayan dosya borçlusu yine reddedilir.
    let research: AddressResearch | ReturnType<typeof notStartedResearch> | null = await this.findResearchForTenant(tenantId, caseDebtorId);
    if (!research) {
      await this.caseDebtorLifecycleGuard.assertActiveByCaseDebtorId(tenantId, caseDebtorId);
      research = notStartedResearch(tenantId, caseDebtorId);
    }

    // İlgili verileri al
    const caseDebtor = await this.prisma.caseDebtor.findFirst({
      where: { id: caseDebtorId, case: { tenantId } },
      include: {
        debtor: {
          select: {
            id: true,
            name: true,
            type: true,
            debtorAddresses: {
              select: { id: true, source: true, verified: true, confidenceScore: true },
            },
          },
        },
        case: { select: { id: true, fileNumber: true } },
        uyapQueries: {
          select: { queryType: true, status: true, addressesFound: true },
        },
        institutionLetters: {
          select: { institution: true, status: true, addressesFound: true },
        },
        serviceHistory: {
          where: { toStatus: { in: ['RETURNED', 'FAILED'] } },
          select: { id: true, caseDebtorId: true, note: true },
        },
      },
    });

    if (!caseDebtor) {
      throw new NotFoundException('Dosya borçlusu bulunamadı');
    }
    const failedAttempts = await attemptsInForce(this.prisma, tenantId, caseDebtor.serviceHistory);

    // Cross-file adres sayısı (F09 Y-48: süzgeç verilirse okuyana görünmeyen dosyanın adresi sayılmaz)
    const crossFileCount = await this.crossFileService.getCrossFileAddressCount(
      tenantId,
      caseDebtor.debtor.id,
      caseDebtor.case.id,
      caseFilter,
    );

    // Müvekkil bilgi talepleri
    // FINAL-R01 B04-2 (kiracı sınırı): satırın bürosu da süzülür; bürosu dosyanın bürosuyla uyuşmayan satır sayılmaz.
    const clientInfoRequests = await this.prisma.clientInfoRequest.findMany({
      where: { tenantId, caseId: caseDebtor.case.id },
      select: { status: true },
    });

    // İstatistikleri hesapla
    const completedUyapQueries = caseDebtor.uyapQueries.filter(q => q.status === 'COMPLETED').length;
    const totalUyapQueries = caseDebtor.uyapQueries.length;
    const sentInstitutionLetters = caseDebtor.institutionLetters.filter(l => l.status !== 'DRAFT').length;
    const respondedClientRequests = clientInfoRequests.filter(r => r.status === 'RESPONDED').length;

    return {
      ...research,
      debtor: caseDebtor.debtor,
      case: caseDebtor.case,
      caseDebtorLifecycleStatus: caseDebtor.lifecycleStatus,
      caseDebtorLifecycleLabel: caseDebtor.lifecycleStatus,
      uyapQueries: caseDebtor.uyapQueries, // Include for suggestNextAction
      statistics: {
        totalAddresses: caseDebtor.debtor.debtorAddresses.length,
        verifiedAddresses: caseDebtor.debtor.debtorAddresses.filter(a => a.verified).length,
        failedNotifications: failedAttempts.length,
        crossFileAddresses: crossFileCount,
        uyapQueries: {
          total: totalUyapQueries,
          completed: completedUyapQueries,
        },
        institutionLetters: {
          total: caseDebtor.institutionLetters.length,
          sent: sentInstitutionLetters,
        },
        clientInfoRequests: {
          total: clientInfoRequests.length,
          responded: respondedClientRequests,
        },
      },
    };
  }

  /**
   * Araştırmayı başlat
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - AddressDiscoveryController.startResearch() → POST /address-discovery/research/:caseDebtorId/start (start address research)
  /// </remarks>
  async startResearch(tenantId: string, caseDebtorId: string) {
    await this.caseDebtorLifecycleGuard.assertActiveByCaseDebtorId(tenantId, caseDebtorId);
    const research = await this.getOrCreateResearch(tenantId, caseDebtorId);

    if (research.status !== 'NOT_STARTED') {
      return research;
    }

    return this.prisma.addressResearch.update({
      where: { id: research.id },
      data: {
        status: 'IN_PROGRESS',
        startedAt: new Date(),
      },
    });
  }

  /**
   * Sonraki aksiyonu öner
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - AddressDiscoveryController.getSuggestions() → GET /address-discovery/research/:caseDebtorId/suggestions (next action suggestions)
  /// </remarks>
  async suggestNextAction(tenantId: string, caseDebtorId: string, caseFilter?: Prisma.CaseWhereInput): Promise<ResearchSuggestion[]> {
    await this.caseDebtorLifecycleGuard.assertActiveByCaseDebtorId(tenantId, caseDebtorId);
    const status = await this.getResearchStatus(tenantId, caseDebtorId, caseFilter);
    const suggestions: ResearchSuggestion[] = [];

    const { statistics, debtor } = status;
    const debtorType = debtor.type;

    // 1. Müvekkil bilgi talebi gönderilmemiş
    if (statistics.clientInfoRequests.total === 0) {
      suggestions.push({
        action: 'SEND_CLIENT_INFO_REQUEST',
        priority: 1,
        reason: 'Müvekkile henüz bilgi talebi gönderilmedi',
        description: 'Müvekkile borçlu adres/telefon bilgisi talep e-postası gönderin',
      });
    }

    // 2. 2+ başarısız tebligat → UYAP AA öner
    if (statistics.failedNotifications >= 2) {
      // UYAP sorguları henüz implement edilmedi, sadece öneri göster
      suggestions.push({
        action: 'SUGGEST_UYAP_QUERY',
        actionCode: 'AA',
        priority: 2,
        reason: `${statistics.failedNotifications} başarısız tebligat var`,
        description: 'UYAP MERNİS (AA) sorgusu yapın',
      });
    }

    // 3. Borçlu tipine göre sorgu önerileri
    const recommendedQueries = debtorType === 'COMPANY' || debtorType === 'PUBLIC_INSTITUTION'
      ? COMPANY_QUERIES
      : INDIVIDUAL_QUERIES;

    const completedQueryCodes = (status as any).uyapQueries
      ?.filter((q: any) => q.status === 'COMPLETED')
      .map((q: any) => this.getQueryCode(q.queryType)) || [];

    for (const code of recommendedQueries) {
      if (!completedQueryCodes.includes(code)) {
        const queryInfo = QUERY_HIERARCHY.find(q => q.code === code);
        if (queryInfo) {
          suggestions.push({
            action: 'SUGGEST_UYAP_QUERY',
            actionCode: code,
            priority: queryInfo.priority + 10,
            reason: `${queryInfo.name} sorgusu henüz yapılmadı`,
            description: `UYAP ${queryInfo.name} (${code}) sorgusu yapın`,
          });
        }
      }
    }

    // 4. Cross-file adres var
    if (statistics.crossFileAddresses > 0) {
      suggestions.push({
        action: 'CHECK_CROSS_FILE',
        priority: 3,
        reason: `Başka dosyalarda ${statistics.crossFileAddresses} farklı adres bulundu`,
        description: 'Diğer dosyalardaki adresleri inceleyin ve kopyalayın',
      });
    }

    // 5. 3+ iade → Kurum yazısı öner
    if (statistics.failedNotifications >= 3 && statistics.institutionLetters.sent === 0) {
      suggestions.push({
        action: 'SUGGEST_INSTITUTION_LETTER',
        priority: 4,
        reason: `${statistics.failedNotifications} başarısız tebligat var, kurum yazısı gerekebilir`,
        description: 'SGK, Vergi Dairesi veya Ticaret Sicili\'ne yazı gönderin',
      });
    }

    // Önceliğe göre sırala
    return suggestions.sort((a, b) => a.priority - b.priority);
  }

  /**
   * Araştırma timeline'ını getir (F08 K4 + EK-1: bilgi talebi satırlarında adres ve yanıt notu okuyucuya göre daralır)
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - AddressDiscoveryController.getResearchTimeline() → GET /address-discovery/research/:caseDebtorId/timeline (adres araştırma geçmişi)
  /// </remarks>
  async getResearchTimeline(tenantId: string, caseDebtorId: string, actor?: ClientWorkspaceCommandActor): Promise<ResearchTimelineItem[]> {
    const caseDebtor = await this.prisma.caseDebtor.findFirst({
      where: { id: caseDebtorId },
      include: { case: { select: { tenantId: true, id: true } } },
    });

    if (!caseDebtor || caseDebtor.case.tenantId !== tenantId) {
      throw new NotFoundException('Dosya borçlusu bulunamadı');
    }

    const timeline: ResearchTimelineItem[] = [];
    const lifecycleMetadata = {
      caseDebtorLifecycleStatus: caseDebtor.lifecycleStatus as 'ACTIVE' | 'PASSIVE',
      caseDebtorLifecycleLabel: caseDebtor.lifecycleStatus,
    };

    // Müvekkil bilgi talepleri
    // FINAL-R01 B04-2 (kiracı sınırı): satırın bürosu da süzülür; bürosu dosyanın bürosuyla uyuşmayan satır dönmez.
    const clientRequests = await this.prisma.clientInfoRequest.findMany({
      where: { tenantId, caseId: caseDebtor.case.id },
      orderBy: { sentAt: 'desc' },
    });

    const reader = await this.clientInfoRequestService.infoRequestReader(tenantId, caseDebtor.case.id, actor);
    for (const req of clientRequests.map(row => presentInfoRequest(row, reader))) {
      timeline.push({
        date: req.sentAt,
        type: 'CLIENT_INFO',
        title: 'Müvekkil Bilgi Talebi',
        description: `E-posta gönderildi: ${req.emailTo}`,
        status: req.status,
        ...lifecycleMetadata,
      });

      if (req.respondedAt) {
        timeline.push({
          date: req.respondedAt,
          type: 'CLIENT_INFO',
          title: 'Müvekkil Yanıtı',
          description: req.responseNotes || 'Yanıt alındı',
          status: 'RESPONDED',
          ...lifecycleMetadata,
        });
      }
    }

    // UYAP sorguları
    const uyapQueries = await this.prisma.uyapQuery.findMany({
      where: { caseDebtorId },
      orderBy: { requestedAt: 'desc' },
    });

    for (const query of uyapQueries) {
      const queryInfo = QUERY_HIERARCHY.find(q => q.type === query.queryType);
      timeline.push({
        date: query.requestedAt,
        type: 'UYAP_QUERY',
        title: `UYAP Sorgusu: ${queryInfo?.name || query.queryType}`,
        description: `Sorgu kodu: ${query.queryCode}`,
        status: query.status,
        metadata: { addressesFound: query.addressesFound },
        ...lifecycleMetadata,
      });
    }

    // Kurum yazıları
    const letters = await this.prisma.institutionLetter.findMany({
      where: { caseDebtorId },
      orderBy: { createdAt: 'desc' },
    });

    for (const letter of letters) {
      timeline.push({
        date: letter.createdAt,
        type: 'INSTITUTION_LETTER',
        title: `Kurum Yazısı: ${letter.institution}`,
        description: letter.subject,
        status: letter.status,
        metadata: { addressesFound: letter.addressesFound },
        ...lifecycleMetadata,
      });
    }

    // Tarihe göre sırala (en yeni en üstte)
    return timeline.sort((a, b) => b.date.getTime() - a.date.getTime());
  }

  /**
   * Araştırma durumunu güncelle
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - AddressDiscoveryService.updateResearchStatus() → internal research progress update
  /// </remarks>
  async updateResearchStatus(
    tenantId: string,
    caseDebtorId: string,
    updates: Partial<{
      clientInfoRequested: boolean;
      uyapQueriesCompleted: boolean;
      crossFileChecked: boolean;
      institutionLettersSent: boolean;
      totalAddressesFound: number;
      failedNotifications: number;
    }>,
  ) {
    await this.caseDebtorLifecycleGuard.assertActiveByCaseDebtorId(tenantId, caseDebtorId);
    const research = await this.getOrCreateResearch(tenantId, caseDebtorId);

    return this.prisma.addressResearch.update({
      where: { id: research.id },
      data: updates,
    });
  }

  /**
   * Araştırmayı tamamla
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - AddressDiscoveryController.completeResearch() → PUT /address-discovery/research/:caseDebtorId/complete (historical closure)
  /// </remarks>
  async completeResearch(tenantId: string, caseDebtorId: string) {
    const research = await this.getOrCreateResearch(tenantId, caseDebtorId);

    return this.prisma.addressResearch.update({
      where: { id: research.id },
      data: {
        status: 'COMPLETED',
        completedAt: new Date(),
      },
    });
  }

  /**
   * Araştırmayı tükendi olarak işaretle
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - AddressDiscoveryController.markAsExhausted() → PUT /address-discovery/research/:caseDebtorId/exhausted (historical closure)
  /// </remarks>
  async markAsExhausted(tenantId: string, caseDebtorId: string) {
    const research = await this.getOrCreateResearch(tenantId, caseDebtorId);

    return this.prisma.addressResearch.update({
      where: { id: research.id },
      data: {
        status: 'EXHAUSTED',
        completedAt: new Date(),
      },
    });
  }

  /**
   * Query type'dan kod al
   */
  private getQueryCode(queryType: string): string {
    const query = QUERY_HIERARCHY.find(q => q.type === queryType);
    return query?.code || '';
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - AddressDiscoveryService.getOrCreateResearch() → tenant-safe existing AddressResearch lookup before optional create
  /// - AddressDiscoveryService.getResearchStatus() → salt okuma
  /// </remarks>
  private async findResearchForTenant(tenantId: string, caseDebtorId: string) {
    return this.prisma.addressResearch.findFirst({
      where: { tenantId, caseDebtorId },
    });
  }
}

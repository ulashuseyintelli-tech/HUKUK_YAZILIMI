import { turkeyDayStart } from '@/common/turkey-calendar';
import { ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { writeCaseInOrder } from '@/common/case-task-order';
import { RecipeService } from './recipe.service';
import { TaskOrchestratorService } from './task-orchestrator.service';
import { EvidenceService } from './evidence.service';
// CAN-P0-002-A1: isAutomationEnabled artik CaseService.patchFlags() (canonical owner) uzerinden yaziliyor.
import { CaseService } from '../case/case.service';
import { NextBestAction, CaseDigitalTwin, StageTag, IcraType } from './types/recipe.types';
import { StateMachine, CaseEvent, STAGE_METADATA } from './state-machine';
import { getStageFlow, requiresFinalizationStage } from './config/stage-flows.config';
import { DEFAULT_PARAMS, getObjectionDeadlineDays } from './config/params.config';
import { determineChannel, getChannelDisplayName } from './config/channel-matrix.config';
import { getScreen, getScreenByNavPath, getAllScreenIds, UyapScreen } from './config/ui-map.config';

/**
 * ICRABOT SERVICE
 * 
 * Ana orkestrasyon servisi.
 * Tüm icrabot işlemlerini koordine eder.
 */
@Injectable()
export class IcrabotService {
  private readonly logger = new Logger(IcrabotService.name);

  constructor(
    private prisma: PrismaService,
    private recipeService: RecipeService,
    private taskOrchestrator: TaskOrchestratorService,
    private evidenceService: EvidenceService,
    private caseService: CaseService,
  ) {}

  // Prisma client'a erişim (generate sonrası düzelecek)
  private get db(): any {
    return this.prisma;
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - IcrabotService.getDigitalTwin() -> GET /icrabot/cases/:caseId/twin
  /// - IcrabotService.getNextBestActions() -> GET /icrabot/cases/:caseId/next-actions
  /// - IcrabotService.getPendingTasks() -> GET /icrabot/cases/:caseId/tasks
  /// - IcrabotService.getEvidenceReport() -> GET /icrabot/cases/:caseId/evidence
  /// - IcrabotService.processEvent() -> POST /icrabot/cases/:caseId/transition (DBND-B1B)
  /// - IcrabotService.getAvailableTransitions() -> GET /icrabot/cases/:caseId/transitions (DBND-B1B)
  /// DBND-B1/B1B: caseId'nin çağıran tenant'a ait olduğunu doğrular; aksi halde bu
  /// endpointler tenant filtresi olmadan başka tenant'ın borçlu/varlık/tebligat/tahsilat/
  /// kanıt verisini döndürüyor, processEvent ise dosya aşamasını (workflowStage) ve
  /// lifecycle geçmişini cross-tenant değiştirebiliyordu (yazma yolu, IDOR).
  /// </remarks>
  private async assertCaseTenant(caseId: string, tenantId: string): Promise<void> {
    const exists = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
      select: { id: true },
    });
    if (!exists) {
      throw new NotFoundException(`Dosya bulunamadı: ${caseId}`);
    }
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - IcrabotService.cancelTask() -> POST /icrabot/tasks/:taskId/cancel
  /// - IcrabotService.approveTask() -> POST /icrabot/tasks/:taskId/approve
  /// DBND-B1C: taskId'nin çağıran tenant'a ait olduğunu doğrular; aksi halde bu 2
  /// endpoint tenant filtresi olmadan başka tenant'ın bot görevini onaylayabiliyor/
  /// iptal edebiliyordu (yazma yolu, IDOR).
  /// </remarks>
  private async assertTaskTenant(taskId: string, tenantId: string): Promise<void> {
    const exists = await this.prisma.botTask.findFirst({
      where: { id: taskId, tenantId },
      select: { id: true },
    });
    if (!exists) {
      throw new NotFoundException(`Görev bulunamadı: ${taskId}`);
    }
  }

  /**
   * Dosya için dijital ikiz getir
   */
  async getDigitalTwin(caseId: string, tenantId: string): Promise<CaseDigitalTwin> {
    await this.assertCaseTenant(caseId, tenantId);

    const twin = await this.recipeService.buildDigitalTwin(caseId, tenantId);

    // Next actions hesapla
    twin.nextActions = await this.recipeService.calculateNextBestActions(caseId, tenantId);

    return twin;
  }

  /**
   * Dosya için Next Best Actions getir
   */
  async getNextBestActions(caseId: string, tenantId: string): Promise<NextBestAction[]> {
    await this.assertCaseTenant(caseId, tenantId);
    return this.recipeService.calculateNextBestActions(caseId, tenantId);
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - IcrabotController.startAutomation() -> POST /icrabot/cases/:caseId/start
  /// CAN-P0-002-A1: `isAutomationEnabled` artık ham `prisma.case.update()` yerine
  /// `CaseService.patchFlags()` (canonical owner, allowlist'li+audit'li+tenant-guard'lı)
  /// üzerinden yazılıyor. `isAutoMode` yazımı BİLİNÇLİ OLARAK aynen bırakıldı — bu alan
  /// ayrı bounded context'e ait (CAN-P0-002-A2'nin kapsamı, bu değişikliğe dahil değil).
  /// </remarks>
  /**
   * Dosya için otomasyonu başlat
   */
  async startAutomation(caseId: string, tenantId: string, userId?: string): Promise<{
    tasksEnqueued: number;
    tasks: string[];
  }> {
    // Next best actions hesapla
    const actions = await this.getNextBestActions(caseId, tenantId);

    // Otomatik çalıştırılabilir olanları kuyruğa ekle
    const autoActions = actions.filter(a => a.canAutoExecute);

    const tasks = await this.taskOrchestrator.enqueueTasks(
      autoActions.map(a => a.recipeId),
      caseId,
      tenantId
    );

    // Otomasyon izni (isAutomationEnabled): canonical owner, audit'li.
    await this.caseService.patchFlags(tenantId, caseId, { isAutomationEnabled: true }, { userId });

    // Kullanıcı otomasyon toggle'ı (isAutoMode): CAN-P0-002-A2 kapsamı, davranış DEĞİŞMEDİ.
    await writeCaseInOrder(this.prisma, [caseId], this.prisma.case.update({
      where: { id: caseId },
      data: {
        isAutoMode: true,
      },
    }));

    this.logger.log(`Automation started for case ${caseId}: ${tasks.length} tasks enqueued`);

    return {
      tasksEnqueued: tasks.length,
      tasks: autoActions.map(a => a.recipeName),
    };
  }

  /// <remarks>
  /// Çağrıldığı yerler:
  /// - IcrabotController.stopAutomation() -> POST /icrabot/cases/:caseId/stop
  /// CAN-P0-002-A1: `isAutomationEnabled` artık `CaseService.patchFlags()` üzerinden
  /// yazılıyor (bkz. startAutomation() üstündeki not). `isAutoMode` aynen bırakıldı.
  /// </remarks>
  /**
   * Dosya için otomasyonu durdur
   */
  async stopAutomation(caseId: string, tenantId: string, userId?: string): Promise<void> {
    await this.assertCaseTenant(caseId, tenantId);

    // Bekleyen görevleri iptal et
    await this.db.botTask.updateMany({
      where: {
        caseId,
        status: { in: ['PENDING', 'QUEUED'] },
      },
      data: {
        status: 'CANCELLED',
        lastError: 'Automation stopped by user',
      },
    });

    // Otomasyon izni (isAutomationEnabled): canonical owner, audit'li.
    await this.caseService.patchFlags(tenantId, caseId, { isAutomationEnabled: false }, { userId });

    // Kullanıcı otomasyon toggle'ı (isAutoMode): CAN-P0-002-A2 kapsamı, davranış DEĞİŞMEDİ.
    await writeCaseInOrder(this.prisma, [caseId], this.db.case.update({
      where: { id: caseId },
      data: {
        isAutoMode: false,
      },
    }));

    this.logger.log(`Automation stopped for case ${caseId}`);
  }

  /**
   * Belirli bir recipe'yi manuel çalıştır
   */
  async runRecipeManually(
    caseId: string,
    recipeId: string,
    tenantId: string,
    userId: string
  ): Promise<{ taskId: string }> {
    const recipe = this.recipeService.getRecipeById(recipeId);
    if (!recipe) {
      throw new NotFoundException(`Recipe bulunamadı: ${recipeId}`);
    }

    const task = await this.taskOrchestrator.enqueueTask({
      recipeId,
      caseId,
      tenantId,
      priority: 'HIGH', // Manuel çalıştırma yüksek öncelikli
      inputData: { triggeredBy: userId, manual: true },
    });

    // Onay gerektiriyorsa hemen onayla (manuel çalıştırma)
    if (recipe.requiresApproval) {
      await this.taskOrchestrator.approveTask(task.id, userId);
    }

    return { taskId: task.id };
  }

  /**
   * Dosya için bekleyen görevleri getir
   */
  async getPendingTasks(caseId: string, tenantId: string): Promise<any[]> {
    await this.assertCaseTenant(caseId, tenantId);
    return this.taskOrchestrator.getPendingTasks(caseId, tenantId);
  }

  /**
   * Görevi onayla
   */
  async approveTask(taskId: string, tenantId: string, userId: string): Promise<void> {
    await this.assertTaskTenant(taskId, tenantId);
    await this.taskOrchestrator.approveTask(taskId, userId);
  }

  /**
   * Görevi iptal et
   */
  async cancelTask(taskId: string, tenantId: string, reason?: string): Promise<void> {
    await this.assertTaskTenant(taskId, tenantId);
    await this.taskOrchestrator.cancelTask(taskId, reason);
  }

  /**
   * Dosya için kanıt raporu getir
   */
  async getEvidenceReport(caseId: string, tenantId: string): Promise<any> {
    await this.assertCaseTenant(caseId, tenantId);
    return this.evidenceService.generateEvidenceReport(caseId, tenantId);
  }

  /**
   * Tüm recipe'leri getir
   */
  getRecipes(): any[] {
    return this.recipeService.getAllRecipes().map(r => ({
      id: r.recipeId,
      name: r.name,
      description: r.description,
      stageTags: r.stageTags,
      priority: r.priority,
      requiresApproval: r.requiresApproval,
      isActive: r.isActive,
    }));
  }

  /**
   * Kuyruk istatistiklerini getir
   */
  async getQueueStats(tenantId: string): Promise<any> {
    // SEC-TENANT-HARDEN-P01 (ICRABOT-TID-01): fail-closed. Aggregate count sorgusu olduğu
    // için assertCaseTenant/assertTaskTenant (belirli bir case/task sahiplik kontrolü) burada
    // uygulanamaz — bunun yerine explicit guard, bu dosyadaki diğer hardened metotların
    // required-tenantId sözleşmesiyle aynı ilkeyi (fail-closed) izler.
    if (!tenantId) {
      throw new ForbiddenException('Tenant context required');
    }
    return this.taskOrchestrator.getQueueStats(tenantId);
  }

  /**
   * Tenant için otomasyon dashboard verisi
   */
  async getDashboard(tenantId: string): Promise<{
    queueStats: any;
    recentTasks: any[];
    activeCases: number;
    todayActions: number;
  }> {
    const [queueStats, recentTasks, activeCases, todayActions] = await Promise.all([
      this.getQueueStats(tenantId),
      this.db.botTask.findMany({
        where: { tenantId },
        orderBy: { createdAt: 'desc' },
        take: 10,
        include: {
          case: { select: { fileNumber: true } },
        },
      }),
      this.db.case.count({
        where: {
          tenantId,
          isAutomationEnabled: true,
          status: 'ACTIVE',
        },
      }),
      this.db.botTask.count({
        where: {
          tenantId,
          status: 'COMPLETED',
          completedAt: { gte: turkeyDayStart() },
        },
      }),
    ]);

    return {
      queueStats,
      recentTasks,
      activeCases,
      todayActions,
    };
  }

  /**
   * E-tebligat durumu kontrol et (manuel tetikleme)
   */
  async checkEtebligatStatus(caseId: string, tenantId: string): Promise<{ taskId: string }> {
    return this.runRecipeManually(caseId, 'FetchEtebligatStatuses', tenantId, 'system');
  }

  /**
   * Kesinleşme kontrolü yap (manuel tetikleme)
   */
  async checkFinalization(caseId: string, tenantId: string): Promise<{ taskId: string }> {
    return this.runRecipeManually(caseId, 'DetectFinalizationCandidate', tenantId, 'system');
  }

  /**
   * Varlık sorgularını başlat (manuel tetikleme)
   */
  async runAssetQueries(caseId: string, tenantId: string): Promise<{ taskId: string }> {
    return this.runRecipeManually(caseId, 'RunAssetQueriesBatch', tenantId, 'system');
  }

  /**
   * Safahat senkronizasyonu (manuel tetikleme)
   */
  async syncSafahat(caseId: string, tenantId: string): Promise<{ taskId: string }> {
    return this.runRecipeManually(caseId, 'SyncSafahatTimeline', tenantId, 'system');
  }

  // ==================== STATE MACHINE ====================

  /**
   * Event ile aşama geçişi yap
   * v3: İcra türü bazlı geçiş
   */
  async processEvent(
    caseId: string,
    event: CaseEvent,
    tenantId: string,
    context?: Record<string, any>
  ): Promise<{
    success: boolean;
    previousStage?: StageTag;
    newStage?: StageTag;
    actionsTriggered?: string[];
    message: string;
  }> {
    await this.assertCaseTenant(caseId, tenantId);

    const twin = await this.recipeService.buildDigitalTwin(caseId, tenantId);
    const currentStage = twin.stage;
    const icraType = twin.icraType;

    // Context'e icraType ekle
    const fullContext = { ...context, icraType };

    // Geçiş yapılabilir mi kontrol et
    const transition = StateMachine.transition(currentStage, event, fullContext);

    if (!transition) {
      return {
        success: false,
        previousStage: currentStage,
        message: `${currentStage} aşamasından ${event} eventi ile geçiş yapılamaz (icraType: ${icraType})`,
      };
    }

    // Aşamayı güncelle
    await writeCaseInOrder(this.prisma, [caseId], this.prisma.case.update({
      where: { id: caseId },
      data: {
        workflowStage: this.mapStageToWorkflow(transition.newStage) as any,
      },
    }));

    // Lifecycle event ekle
    await this.prisma.caseLifecycle.create({
      data: {
        caseId,
        stage: transition.newStage as any,
        action: `STAGE_TRANSITION_${event}`,
        description: transition.description,
        triggeredBy: 'AUTO',
        metadata: {
          event,
          previousStage: currentStage,
          newStage: transition.newStage,
          icraType,
          context,
        },
      },
    });

    // Tetiklenen recipe'leri kuyruğa ekle
    if (transition.actions.length > 0) {
      const caseData = await this.prisma.case.findUnique({
        where: { id: caseId },
        select: { tenantId: true },
      });

      if (caseData) {
        await this.taskOrchestrator.enqueueTasks(
          transition.actions,
          caseId,
          caseData.tenantId
        );
      }
    }

    this.logger.log(
      `Stage transition: ${currentStage} → ${transition.newStage} (event: ${event}, icraType: ${icraType})`
    );

    return {
      success: true,
      previousStage: currentStage,
      newStage: transition.newStage,
      actionsTriggered: transition.actions,
      message: transition.description,
    };
  }

  /**
   * Mevcut aşamadan yapılabilecek geçişleri getir
   * v3: İcra türüne göre filtreleme
   */
  async getAvailableTransitions(caseId: string, tenantId: string): Promise<{
    currentStage: StageTag;
    icraType: IcraType;
    transitions: Array<{
      event: CaseEvent;
      targetStage: StageTag;
      description: string;
    }>;
  }> {
    await this.assertCaseTenant(caseId, tenantId);

    const twin = await this.recipeService.buildDigitalTwin(caseId, tenantId);
    const currentStage = twin.stage;
    const icraType = twin.icraType;

    const transitions = StateMachine.getAvailableTransitions(currentStage, icraType);

    return {
      currentStage,
      icraType,
      transitions: transitions.map(t => ({
        event: t.event,
        targetStage: t.to,
        description: t.description,
      })),
    };
  }

  /**
   * Aşama metadata'sını getir
   */
  getStageMetadata(): typeof STAGE_METADATA {
    return STAGE_METADATA;
  }

  /**
   * v3: İcra türüne göre stage akışını getir
   */
  getStageFlow(icraType: IcraType) {
    return getStageFlow(icraType);
  }

  /**
   * v3: İcra türüne göre kesinleşme gerekli mi?
   */
  requiresFinalization(icraType: IcraType): boolean {
    return requiresFinalizationStage(icraType);
  }

  /**
   * v3: İcra türüne göre itiraz süresini getir
   */
  getObjectionDeadline(icraType: IcraType): number {
    return getObjectionDeadlineDays(icraType);
  }

  /**
   * v3: Borçlu için tebligat kanalını belirle
   */
  determineDebtorChannel(debtor: {
    hasUetsAddress: boolean;
    hasPhysicalAddress: boolean;
    requiresPhysicalCopy?: boolean;
  }): { channel: string; displayName: string } {
    const channel = determineChannel(debtor);
    return {
      channel,
      displayName: getChannelDisplayName(channel),
    };
  }

  /**
   * v3: Sistem parametrelerini getir
   */
  getParams() {
    return DEFAULT_PARAMS;
  }

  // ==================== UI MAP ====================

  /**
   * v2: UYAP ekran bilgisini getir
   */
  getUyapScreen(screenId: string): UyapScreen | undefined {
    return getScreen(screenId);
  }

  /**
   * v2: Navigasyon yoluna göre ekran bul
   */
  getUyapScreenByNavPath(navPath: string[]): UyapScreen | undefined {
    return getScreenByNavPath(navPath);
  }

  /**
   * v2: Tüm UYAP ekran ID'lerini getir
   */
  getAllUyapScreenIds(): string[] {
    return getAllScreenIds();
  }

  /**
   * StageTag'i WorkflowStage'e map et
   */
  private mapStageToWorkflow(stage: StageTag): string {
    const mapping: Record<StageTag, string> = {
      ACILIS: 'INITIAL',
      TEBLIGAT: 'PAYMENT_ORDER',
      KESINLESME: 'ENFORCEMENT',
      VARLIK: 'ENFORCEMENT',
      HACIZ: 'SEIZURE',
      TAHSILAT: 'PARTIAL_PAYMENT',
      SATIS: 'SALE_REQUEST',
      KAPANIS: 'FULL_PAYMENT',
    };
    return mapping[stage] || 'INITIAL';
  }
}

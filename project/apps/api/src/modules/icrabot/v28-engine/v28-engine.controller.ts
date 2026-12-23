/**
 * v28 Engine Controller
 * 
 * UYAP Event Ingestion ve Engine API endpoints.
 * OpenAPI spec: v28_decision_timeline/api/openapi.yaml
 */
import {
  Controller,
  Post,
  Get,
  Delete,
  Body,
  Param,
  Query,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Optional,
  Req,
  UseGuards,
} from '@nestjs/common';
import { tenantScopeFromRequestUser } from './outbox-scope';
import { caseVisibility } from './case-visibility';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { CaseViewScoped, CaseViewScopedBy } from '../../case/case-view-scope.guard';
import { CaseViewScopeService } from '../../case/case-view-scope.service';
import { AdminGuard } from '../../auth/guards/admin.guard';
// F02-C B-4 (owner kararı 31.10.2026): VIEWER yazma reddi — sınıf düzeyi, JwtAuthGuard'dan SONRA, containment guard'larından ÖNCE.
import { AllowViewerReadOnlyPost, ViewerWriteDenyGuard } from '../../auth/guards/viewer-write-deny.guard';
import { UyapEventIngestService, UyapEvent } from './uyap-event-ingest.service';
import { FactStoreService } from './factstore.service';
import { TimelineService, TimelineEntryType, TimelineSeverity, TimelineSource } from './timeline.service';
import { OutboxService } from './outbox.service';
import { RuleLoaderService } from './rule-loader.service';
import { ActionHandlerService } from './action-handler.service';
import { ComputeRegistryService } from './compute-registry.service';
import { EngineRunService } from './engine-run.service';
import { ScenarioHarnessService, BUILT_IN_SCENARIOS } from './scenario-harness.service';
import { ActionFeedbackService } from './action-feedback.service';
import {
  IcrabotV28DevSurfaceGuard,
  IcrabotV28ExternalIngestGuard,
  IcrabotV28UnsafeMutationGuard,
} from './guards/v28-surface.guard';

// ============ UYAP Event Ingest Controller ============
@Controller('icrabot/v28/events')
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard, IcrabotV28ExternalIngestGuard) // F02-C B-4: VIEWER yazamaz; dış ingest bayrağı (KAPALI) değişmez
export class UyapEventController {
  constructor(
    private readonly ingestService: UyapEventIngestService,
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
  ) {}

  @Post()
  @CaseViewScopedBy('body', 'case_id') // K-EK-09: dosya kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  @HttpCode(HttpStatus.OK)
  async ingestEvent(@Req() req: any, @Body() event: UyapEvent) {
    // Y-25: dosyanın bürosu bayraktan bağımsız denetlenir; başka büronun dosyası var olmayan dosyayla aynı 404'ü alır.
    return this.ingestService.ingestEvent(event, tenantScopeFromRequestUser(req.user));
  }

  @Post('batch')
  @HttpCode(HttpStatus.OK)
  async ingestBatch(@Req() req: any, @Body() events: UyapEvent[]) {
    // K-EK-09 / Y-25: olay başına kapsam; görünmeyen ya da başka büroya ait dosyanın olayı var olmayan dosyanınki gibi sonuçlanır.
    const scope = await caseVisibility(this.caseViewScope, req.user, async () => events.map((event) => event.case_id));
    return this.ingestService.ingestBatch(events, scope);
  }
}

// ============ FactStore Controller ============
@Controller('icrabot/v28/facts')
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard) // F02-C B-4 (owner kararı 31.10.2026): VIEWER yazamaz (GET'ler açık; containment bayrakları değişmez)
export class FactStoreController {
  constructor(
    private readonly factStore: FactStoreService,
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
  ) {}

  // V28-TENANT-ISOLATION-CLOSEOUT-R01: FactStore'un TUM yuzeyleri tenant-scoped.
  // Kapsam authority'si YALNIZ dogrulanmis `req.user.tenantId`.
  @Get(':caseId')
  @CaseViewScoped() // F02 P3 tarama S11: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  async getSnapshot(@Req() req: any, @Param('caseId') caseId: string) {
    return this.factStore.getSnapshot(caseId, tenantScopeFromRequestUser(req.user));
  }

  @Get(':caseId/fact/:key')
  @CaseViewScoped() // F02 P3 tarama S11: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  async getFact(
    @Req() req: any,
    @Param('caseId') caseId: string,
    @Param('key') key: string,
  ) {
    const value = await this.factStore.getFact(caseId, key, tenantScopeFromRequestUser(req.user));
    return { key, value };
  }

  @Get(':caseId/flag/:key')
  @CaseViewScoped() // F02 P3 tarama S11: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  async getFlag(
    @Req() req: any,
    @Param('caseId') caseId: string,
    @Param('key') key: string,
  ) {
    const value = await this.factStore.getFlag(caseId, key, tenantScopeFromRequestUser(req.user));
    return { key, value };
  }

  @Get(':caseId/audit')
  @CaseViewScoped() // F02 P3 tarama S11: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  async getAuditHistory(
    @Req() req: any,
    @Param('caseId') caseId: string,
    @Query('limit') limit?: string,
  ) {
    return this.factStore.getAuditHistory(
      caseId,
      tenantScopeFromRequestUser(req.user),
      limit ? parseInt(limit) : 100,
    );
  }

  // ==================== v28_factstore_actions EXTENSIONS ====================

  @Post(':caseId/batch')
  @CaseViewScoped() // K-EK-09: dosya kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  @HttpCode(HttpStatus.OK)
  async batchWrite(
    @Req() req: any,
    @Param('caseId') caseId: string,
    @Body() body: { facts?: Record<string, any>; flags?: Record<string, boolean>; meta?: any },
  ) {
    return this.factStore.batchWrite(
      caseId,
      body.facts || {},
      body.flags || {},
      body.meta || {},
      tenantScopeFromRequestUser(req.user),
    );
  }

  @Post(':caseId/fact/:key')
  @CaseViewScoped() // K-EK-09: dosya kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  @HttpCode(HttpStatus.OK)
  async setFact(
    @Req() req: any,
    @Param('caseId') caseId: string,
    @Param('key') key: string,
    @Body() body: { value: any; meta?: any },
  ) {
    await this.factStore.setFacts(
      caseId,
      { [key]: body.value },
      body.meta || {},
      tenantScopeFromRequestUser(req.user),
    );
    return { ok: true, key, value: body.value };
  }

  @Post(':caseId/flag/:key')
  @CaseViewScoped() // K-EK-09: dosya kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  @HttpCode(HttpStatus.OK)
  async setFlag(
    @Req() req: any,
    @Param('caseId') caseId: string,
    @Param('key') key: string,
    @Body() body: { value: boolean; meta?: any },
  ) {
    await this.factStore.setFlags(
      caseId,
      { [key]: body.value },
      body.meta || {},
      tenantScopeFromRequestUser(req.user),
    );
    return { ok: true, key, value: body.value };
  }

  @Get(':caseId/pattern/:pattern')
  @CaseViewScoped() // F02 P3 tarama S11: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  async getFactsByPattern(
    @Req() req: any,
    @Param('caseId') caseId: string,
    @Param('pattern') pattern: string,
  ) {
    return this.factStore.getFactsByPattern(
      caseId,
      pattern,
      tenantScopeFromRequestUser(req.user),
    );
  }

  @Get(':caseId/audit/:key')
  @CaseViewScoped() // F02 P3 tarama S11: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  async getKeyAuditHistory(
    @Req() req: any,
    @Param('caseId') caseId: string,
    @Param('key') key: string,
    @Query('limit') limit?: string,
  ) {
    return this.factStore.getKeyAuditHistory(
      caseId,
      key,
      tenantScopeFromRequestUser(req.user),
      limit ? parseInt(limit) : 50,
    );
  }

  @Post(':caseId/increment/:key')
  @CaseViewScoped() // K-EK-09: dosya kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  @HttpCode(HttpStatus.OK)
  async incrementFact(
    @Req() req: any,
    @Param('caseId') caseId: string,
    @Param('key') key: string,
    @Body() body: { delta: number; meta?: any },
  ) {
    const newValue = await this.factStore.incrementFact(
      caseId,
      key,
      body.delta,
      body.meta || {},
      tenantScopeFromRequestUser(req.user),
    );
    return { ok: true, key, value: newValue };
  }

  @Post(':caseId/append/:key')
  @CaseViewScoped() // K-EK-09: dosya kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  @HttpCode(HttpStatus.OK)
  async appendToFact(
    @Req() req: any,
    @Param('caseId') caseId: string,
    @Param('key') key: string,
    @Body() body: { item: any; meta?: any },
  ) {
    const newArray = await this.factStore.appendToFact(
      caseId,
      key,
      body.item,
      body.meta || {},
      tenantScopeFromRequestUser(req.user),
    );
    return { ok: true, key, value: newArray };
  }

  // V28-FACTSTORE-SECURITY-P0-I01: yikici temizleme yuzeyleri fail-closed flag ile
  // kapali ve tenant-scoped'dir. Kapsam authority'si YALNIZ dogrulanmis
  // `req.user.tenantId`; body/query/param'daki tenant iddiasi yok sayilir.
  @Delete(':caseId')
  @CaseViewScoped() // K-EK-09: dosya kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  @HttpCode(HttpStatus.OK)
  @UseGuards(IcrabotV28UnsafeMutationGuard)
  async clearCase(
    @Req() req: any,
    @Param('caseId') caseId: string,
    @Body() body: { meta?: any },
  ) {
    await this.factStore.clearCase(
      caseId,
      body?.meta || {},
      tenantScopeFromRequestUser(req.user),
    );
    return { ok: true, caseId };
  }

  @Post(':caseId/clear')
  @CaseViewScoped() // K-EK-09: dosya kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  @HttpCode(HttpStatus.OK)
  @UseGuards(IcrabotV28UnsafeMutationGuard)
  async clearCasePost(
    @Req() req: any,
    @Param('caseId') caseId: string,
    @Body() body: { meta?: any },
  ) {
    await this.factStore.clearCase(
      caseId,
      body?.meta || {},
      tenantScopeFromRequestUser(req.user),
    );
    return { ok: true, caseId };
  }

  // GLOBAL ENUMERATION KAPATILDI: sonuc kumesi cagiranin tenant'ina indirgenir; K-EK-09: bayrak açıkken yalnız gördüğü dosyalara.
  @Get('by-flag/:key')
  async getCasesWithFlag(
    @Req() req: any,
    @Param('key') key: string,
    @Query('value') value?: string,
  ) {
    const boolValue = value !== 'false';
    const caseIds = await this.factStore.getCasesWithFlag(
      key,
      boolValue,
      await caseVisibility(this.caseViewScope, req.user, (tenant) => this.factStore.getCasesWithFlag(key, boolValue, tenant)),
    );
    return { key, value: boolValue, caseIds, count: caseIds.length };
  }

  @Post('bulk-snapshot')
  @HttpCode(HttpStatus.OK)
  async getBulkSnapshots(@Req() req: any, @Body() body: { caseIds: string[] }) {
    const snapshots = await this.factStore.getBulkSnapshots(
      body.caseIds ?? [],
      await caseVisibility(this.caseViewScope, req.user, async () => body.caseIds ?? []),
    );
    return Object.fromEntries(snapshots);
  }
}

// ============ Timeline Controller ============
@Controller('icrabot/v28/timeline')
@UseGuards(JwtAuthGuard)
export class TimelineController {
  constructor(
    private readonly timeline: TimelineService,
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
  ) {}

  /**
   * OpenAPI spec: GET /cases/{case_id}/timeline (cursor-based pagination)
   */
  // V28-XTEN-I02: tum timeline okuma yuzeyleri tenant-scoped.
  @Get(':caseId')
  @CaseViewScoped() // F02 P3 tarama S11: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  async getTimeline(
    @Req() req: any,
    @Param('caseId') caseId: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
    @Query('type') type?: string,
    @Query('severity') severity?: string,
    @Query('source') source?: string,
  ) {
    return this.timeline.getTimelinePaged(caseId, tenantScopeFromRequestUser(req.user), {
      cursor,
      limit: limit ? Math.min(parseInt(limit), 200) : 50,
      type: type as TimelineEntryType,
      severity: severity as TimelineSeverity,
      source: source as TimelineSource,
    });
  }

  @Get(':caseId/stats')
  @CaseViewScoped() // F02 P3 tarama S11: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  async getStats(@Req() req: any, @Param('caseId') caseId: string) {
    return this.timeline.getStats(caseId, tenantScopeFromRequestUser(req.user));
  }

  @Get(':caseId/summary')
  @CaseViewScoped() // F02 P3 tarama S11: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  async getRecentSummary(
    @Req() req: any,
    @Param('caseId') caseId: string,
    @Query('days') days?: string,
  ) {
    return this.timeline.getRecentSummary(
      caseId,
      tenantScopeFromRequestUser(req.user),
      days ? parseInt(days) : 7,
    );
  }

  @Get('run/:runId')
  async getTimelineByRun(@Req() req: any, @Param('runId') runId: string) {
    // K-EK-09: görünmeyen dosyanın koşusu, var olmayan koşu gibi boş liste verir.
    const scope = await caseVisibility(this.caseViewScope, req.user, async (tenant) => (await this.timeline.getTimelineByRun(runId, tenant)).map((e) => e.case_id));
    return this.timeline.getTimelineByRun(runId, scope);
  }

  @Get('entry/:entryId')
  async getEntry(@Req() req: any, @Param('entryId') entryId: string) {
    const scope = await caseVisibility(this.caseViewScope, req.user, async (tenant) => [(await this.timeline.getEntry(entryId, tenant))?.case_id]); // K-EK-09
    const entry = await this.timeline.getEntry(entryId, scope);
    if (!entry) throw new NotFoundException(`Timeline entry not found: ${entryId}`);
    return entry;
  }
}

// ============ Engine Run Controller ============
@Controller('icrabot/v28/runs')
@UseGuards(JwtAuthGuard)
export class EngineRunController {
  constructor(
    private readonly engineRun: EngineRunService,
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
  ) {}

  /**
   * OpenAPI spec: GET /engine/runs/{run_id}
   */
  // V28-XTEN-I02: run okuma yuzeyleri ve global stats tenant-scoped.
  @Get(':runId')
  async getRun(@Req() req: any, @Param('runId') runId: string) {
    // K-EK-09: görünmeyen dosyanın koşusu, var olmayan koşuyla aynı 404'ü verir.
    const scope = await caseVisibility(this.caseViewScope, req.user, async (tenant) => [(await this.engineRun.getRun(runId, tenant)).case_id]);
    return this.engineRun.getRun(runId, scope);
  }

  @Get('case/:caseId')
  @CaseViewScoped() // F02 P3 tarama S11: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  async getRunsByCaseId(
    @Req() req: any,
    @Param('caseId') caseId: string,
    @Query('status') status?: string,
    @Query('ruleId') ruleId?: string,
    @Query('limit') limit?: string,
  ) {
    return this.engineRun.getRunsByCaseId(caseId, tenantScopeFromRequestUser(req.user), {
      status: status as any,
      ruleId,
      limit: limit ? parseInt(limit) : 50,
    });
  }

  @Get('stats')
  async getStats(@Req() req: any, @Query('days') days?: string) {
    return this.engineRun.getStats(
      await caseVisibility(this.caseViewScope, req.user, (tenant) => this.engineRun.getCaseIds(tenant)), // K-EK-09
      days ? parseInt(days) : 7,
    );
  }
}

// ============ Outbox Controller ============
@Controller('icrabot/v28/outbox')
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard) // F02-C B-4 (owner kararı 31.10.2026): VIEWER yazamaz (GET'ler açık; containment bayrakları değişmez)
export class OutboxController {
  constructor(
    private readonly outbox: OutboxService,
    private readonly actionHandler: ActionHandlerService,
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
  ) {}

  /**
   * K-EK-09: dosya kimliği taşımayan kuyruk uçlarının kapsamı — bayrak açıkken yalnız kullanıcının gördüğü dosyaların
   * eylemleri listelenir, sayılır ve işlenir (görünmeyen dosyaların eylemlerini platform zamanlayıcısı işlemeye devam eder).
   */
  private caseVisibility(user: unknown) {
    return caseVisibility(this.caseViewScope, user, (tenant) => this.outbox.getCaseIds(tenant));
  }

  @Get('stats')
  async getStats(@Req() req: any) {
    return this.outbox.getStats(await this.caseVisibility(req.user));
  }

  @Get('pending')
  async getPending(@Req() req: any, @Query('limit') limit?: string) {
    return this.outbox.getPendingActions(
      await this.caseVisibility(req.user),
      limit ? parseInt(limit) : 100,
    );
  }

  @Get('dead-letter')
  async getDeadLetter(@Req() req: any, @Query('limit') limit?: string) {
    return this.outbox.getDeadLetterQueue(
      await this.caseVisibility(req.user),
      limit ? parseInt(limit) : 100,
    );
  }

  @Get('case/:caseId')
  @CaseViewScoped() // F02 P3 tarama S11: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  async getActionsByCaseId(
    @Req() req: any,
    @Param('caseId') caseId: string,
    @Query('status') status?: string,
    @Query('actionType') actionType?: string,
    @Query('limit') limit?: string,
  ) {
    return this.outbox.getActionsByCaseId(tenantScopeFromRequestUser(req.user), caseId, {
      status: status as any,
      actionType,
      limit: limit ? parseInt(limit) : 50,
    });
  }

  @Post('process')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AdminGuard)
  async processPending(@Req() req: any, @Query('limit') limit?: string) {
    const processed = await this.actionHandler.processPendingActions(
      await this.caseVisibility(req.user),
      limit ? parseInt(limit) : 10,
    );
    return { processed };
  }

  @Post(':actionId/retry')
  @HttpCode(HttpStatus.OK)
  @UseGuards(IcrabotV28UnsafeMutationGuard)
  async retryAction(@Req() req: any, @Param('actionId') actionId: string) {
    await this.outbox.retryDeadAction(await this.caseVisibility(req.user), actionId);
    return { success: true };
  }

  // ==================== v28_factstore_actions EXTENSIONS ====================

  @Post('process-retryable')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AdminGuard)
  async processRetryable(@Req() req: any, @Query('limit') limit?: string) {
    const results = await this.actionHandler.processRetryableActions(
      await this.caseVisibility(req.user),
      limit ? parseInt(limit) : 10,
    );
    return {
      processed: results.length,
      success: results.filter(r => r.success).length,
      failed: results.filter(r => !r.success).length,
      results,
    };
  }

  @Get('handlers')
  async getHandlers() {
    return { handlers: this.actionHandler.getRegisteredHandlers() };
  }

  // V28-XTEN-I03: aggregate ve lock listesi tenant-scoped (caseId sizintisi yok).
  @Get('handler-stats')
  async getHandlerStats(@Req() req: any) {
    return this.actionHandler.getHandlerStats(await this.caseVisibility(req.user));
  }

  @Get('locks')
  async getActiveLocks(@Req() req: any) {
    return { locks: this.actionHandler.getActiveLocks(await this.caseVisibility(req.user)) };
  }

  @Post('execute-direct')
  @CaseViewScopedBy('body') // K-EK-09: dosya kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  @HttpCode(HttpStatus.OK)
  @UseGuards(IcrabotV28UnsafeMutationGuard)
  async executeDirect(
    @Req() req: any,
    @Body() body: { actionType: string; payload: Record<string, any>; caseId: string },
  ) {
    await this.actionHandler.executeDirectly(
      body.actionType,
      body.payload,
      body.caseId,
      tenantScopeFromRequestUser(req.user),
    );
    return { ok: true, actionType: body.actionType, caseId: body.caseId };
  }

  @Post('dispatch-batch')
  @HttpCode(HttpStatus.OK)
  @UseGuards(IcrabotV28UnsafeMutationGuard)
  async dispatchBatch(@Req() req: any, @Body() body: { actionIds: string[] }) {
    const results = await this.actionHandler.dispatchBatch(
      body.actionIds,
      await this.caseVisibility(req.user),
    );
    return {
      processed: results.length,
      success: results.filter(r => r.success).length,
      failed: results.filter(r => !r.success).length,
      results,
    };
  }
}

// ============ Actions Controller (OpenAPI spec) ============
@Controller('icrabot/v28/actions')
@UseGuards(JwtAuthGuard)
export class ActionsController {
  constructor(
    private readonly outbox: OutboxService,
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
  ) {}

  /**
   * OpenAPI spec: GET /actions/{action_id}
   */
  @Get(':actionId')
  async getAction(@Req() req: any, @Param('actionId') actionId: string) {
    const scope = await caseVisibility(this.caseViewScope, req.user, async (tenant) => [(await this.outbox.getAction(tenant, actionId))?.case_id]); // K-EK-09
    const action = await this.outbox.getAction(scope, actionId);
    if (!action) throw new NotFoundException(`Action not found: ${actionId}`);
    return action;
  }
}

// ============ Rules Controller ============
@Controller('icrabot/v28/rules')
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard) // F02-C B-4 (owner kararı 31.10.2026): VIEWER yazamaz (GET'ler açık; containment bayrakları değişmez)
export class RulesController {
  constructor(private readonly ruleLoader: RuleLoaderService) {}

  @Get('active')
  async getActiveRules(@Query('pack') packName?: string) {
    if (packName) {
      // Pack bazlı yükleme
      const loaded = await this.ruleLoader.loadActivePack(packName);
      return {
        pack: packName,
        count: loaded.length,
        items: loaded.map(r => ({
          pack: r.packName,
          rule_key: r.ruleKey,
          revision_id: r.revisionId,
          version: r.version,
          sha256: r.sha256,
        })),
      };
    }

    // Tüm aktif kurallar
    const rules = await this.ruleLoader.getActiveRules();
    return {
      count: rules.length,
      rules: rules.map(r => ({
        rule_id: r.rule_id,
        version: r.version,
        when: r.when,
      })),
    };
  }

  @Get('packs')
  async listPacks() {
    const packs = await this.ruleLoader.listActivePacks();
    return { packs };
  }

  @Post('reload')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AdminGuard)
  async reloadRules(@Body() body?: { pack?: string }) {
    this.ruleLoader.invalidateCache(body?.pack);
    
    if (body?.pack) {
      const loaded = await this.ruleLoader.loadActivePack(body.pack);
      return { reloaded: true, pack: body.pack, count: loaded.length };
    }

    const rules = await this.ruleLoader.getActiveRules();
    return { reloaded: true, count: rules.length };
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(AdminGuard)
  async addRule(
    @Body() body: { 
      packName: string; 
      ruleKey: string; 
      content: string;
      createdBy?: string;
      note?: string;
    },
  ) {
    const revisionId = await this.ruleLoader.addRule(
      body.packName,
      body.ruleKey,
      body.content,
      body.createdBy,
      body.note,
    );
    return { revisionId };
  }

  // ==================== ROLLBACK API ====================

  /**
   * Belirli bir revision'ı devre dışı bırakır
   * POST /api/icrabot/v28/rules/disable-revision
   */
  @Post('disable-revision')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AdminGuard)
  async disableRevision(@Body() body: { revisionId: string }) {
    const result = await this.ruleLoader.disableRevision(body.revisionId);
    return { ok: true, ...result, revisionId: body.revisionId };
  }

  /**
   * Belirli bir rule'u devre dışı bırakır
   * POST /api/icrabot/v28/rules/disable-rule
   */
  @Post('disable-rule')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AdminGuard)
  async disableRule(@Body() body: { packName: string; ruleKey: string }) {
    await this.ruleLoader.disableRule(body.packName, body.ruleKey);
    return { ok: true, packName: body.packName, ruleKey: body.ruleKey, disabled: true };
  }

  /**
   * Belirli bir rule'u aktif eder
   * POST /api/icrabot/v28/rules/enable-rule
   */
  @Post('enable-rule')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AdminGuard)
  async enableRule(@Body() body: { packName: string; ruleKey: string }) {
    await this.ruleLoader.enableRule(body.packName, body.ruleKey);
    return { ok: true, packName: body.packName, ruleKey: body.ruleKey, enabled: true };
  }

  /**
   * Belirli bir versiyona pin'ler (rollback)
   * POST /api/icrabot/v28/rules/pin-version
   */
  @Post('pin-version')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AdminGuard)
  async pinVersion(@Body() body: { packName: string; ruleKey: string; version: number }) {
    await this.ruleLoader.pinVersion(body.packName, body.ruleKey, body.version);
    return { ok: true, packName: body.packName, ruleKey: body.ruleKey, pinnedVersion: body.version };
  }

  /**
   * Rule versiyonlarını listeler
   * GET /api/icrabot/v28/rules/versions/:packName/:ruleKey
   */
  @Get('versions/:packName/:ruleKey')
  async getRuleVersions(
    @Param('packName') packName: string,
    @Param('ruleKey') ruleKey: string,
  ) {
    return this.ruleLoader.getRuleVersions(packName, ruleKey);
  }
}

// ============ Compute Registry Controller ============
@Controller('icrabot/v28/compute')
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard) // F02-C B-4 (owner kararı 31.10.2026): VIEWER yazamaz (GET'ler açık; containment bayrakları değişmez)
export class ComputeController {
  constructor(private readonly computeRegistry: ComputeRegistryService) {}

  @Get('engines')
  async listEngines() {
    return { engines: this.computeRegistry.listEngines() };
  }

  @AllowViewerReadOnlyPost() // F02-C B-4: saf parametrik hesap — compute-registry servis yan etki haritası 0 (DB yazma / denetim izi / dış çağrı yok)
  @Post(':engineName')
  @HttpCode(HttpStatus.OK)
  async runEngine(
    @Param('engineName') engineName: string,
    @Body() input: Record<string, any>,
  ) {
    const result = await this.computeRegistry.run(engineName, input);
    return { engine: engineName, result };
  }
}


// ============ Seed Controller (Dev/Test) ============
import { SeedService } from './seed.service';

@Controller('icrabot/v28/seed')
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard, IcrabotV28DevSurfaceGuard) // F02-C B-4: VIEWER yazamaz; dev yüzeyi bayrağı (KAPALI) değişmez
export class SeedController {
  constructor(private readonly seed: SeedService) {}

  /**
   * Dosya için örnek timeline verisi oluşturur (dev/test)
   */
  @Post(':caseId')
  @CaseViewScoped() // K-EK-09: dosya kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  @HttpCode(HttpStatus.CREATED)
  async seedCase(@Req() req: any, @Param('caseId') caseId: string) {
    return this.seed.seedCase(caseId, tenantScopeFromRequestUser(req.user)); // Y-25: yalnız çağıranın bürosundaki dosya
  }

  /**
   * Dosya için örnek UYAP event'leri oluşturur
   */
  @Post(':caseId/uyap-events')
  @CaseViewScoped() // K-EK-09: dosya kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  @HttpCode(HttpStatus.CREATED)
  async seedUyapEvents(
    @Req() req: any,
    @Param('caseId') caseId: string,
    @Query('count') count?: string,
  ) {
    const created = await this.seed.seedUyapEvents(caseId, tenantScopeFromRequestUser(req.user), count ? parseInt(count) : 5);
    return { created };
  }
}

// ============ Scenario Harness Controller (v28_ops_bundle) ============
@Controller('icrabot/v28/scenarios')
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard) // F02-C B-4 (owner kararı 31.10.2026): VIEWER yazamaz (GET'ler açık; containment bayrakları değişmez)
export class ScenarioHarnessController {
  constructor(private readonly harness: ScenarioHarnessService) {}

  @Get()
  async listScenarios() {
    return { scenarios: this.harness.listBuiltInScenarios() };
  }

  @Post('run/:scenarioKey')
  @HttpCode(HttpStatus.OK)
  @UseGuards(IcrabotV28DevSurfaceGuard)
  async runBuiltInScenario(
    @Req() req: any,
    @Param('scenarioKey') scenarioKey: string,
  ) {
    const key = scenarioKey as keyof typeof BUILT_IN_SCENARIOS;
    if (!BUILT_IN_SCENARIOS[key]) {
      throw new NotFoundException(`Scenario not found: ${scenarioKey}`);
    }
    return this.harness.runBuiltInScenario(key, tenantScopeFromRequestUser(req.user));
  }

  @Post('run-all')
  @HttpCode(HttpStatus.OK)
  @UseGuards(IcrabotV28DevSurfaceGuard)
  async runAllScenarios(@Req() req: any) {
    return this.harness.runAllBuiltInScenarios(tenantScopeFromRequestUser(req.user));
  }

  // V28-FACTSTORE-SECURITY-P0-I01: `caseId` cagiran-kontrollu oldugu icin senaryo
  // temizligi de tenant-scoped'dir; kapsam disi gercek bir dosya temizlenemez.
  @Post('run-custom')
  @CaseViewScopedBy('body', 'caseId', { optional: true }) // K-EK-09: dosya verilmişse kapsam; verilmemişse yalnız üretilen test kimliği kullanılır
  @HttpCode(HttpStatus.OK)
  @UseGuards(IcrabotV28DevSurfaceGuard)
  async runCustomScenario(
    @Req() req: any,
    @Body() body: {
      name: string;
      events: Array<{ event_id: string; type: string; [key: string]: any }>;
      expectedTimeline?: any[];
      expectedActions?: any[];
      caseId?: string;
    },
  ) {
    return this.harness.runScenario(
      body.name,
      body.events,
      body.expectedTimeline || [],
      body.expectedActions || [],
      body.caseId,
      tenantScopeFromRequestUser(req.user),
    );
  }
}

// ============ Action Feedback Controller (v28_policy_feedback) ============
@Controller('icrabot/v28/feedback')
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard) // F02-C B-4 (owner kararı 31.10.2026): VIEWER yazamaz (GET'ler açık; containment bayrakları değişmez)
export class ActionFeedbackController {
  constructor(private readonly feedback: ActionFeedbackService) {}

  /**
   * External callback endpoint (Python ActionCallbackView)
   * POST /api/icrabot/v28/feedback/callback
   * 
   * Body: { case_id: string, kind: string, data?: object }
   */
  @Post('callback')
  @CaseViewScopedBy('body', 'case_id') // K-EK-09: dosya kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  @HttpCode(HttpStatus.OK)
  @UseGuards(IcrabotV28ExternalIngestGuard)
  async processCallback(
    @Req() req: any,
    @Body() body: { case_id: string; kind: string; data?: Record<string, any> },
  ) {
    if (!body.case_id) {
      throw new NotFoundException('case_id required');
    }
    return this.feedback.processCallback(body, tenantScopeFromRequestUser(req.user)); // Y-25: yalnız çağıranın bürosundaki dosya
  }

  /**
   * Get last feedback for specific action type
   */
  @Get(':caseId/:actionType')
  @CaseViewScoped() // F02 P3 tarama S11: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  async getLastFeedback(
    @Req() req: any,
    @Param('caseId') caseId: string,
    @Param('actionType') actionType: string,
  ) {
    return this.feedback.getLastFeedback(
      caseId,
      actionType,
      tenantScopeFromRequestUser(req.user),
    );
  }

  /**
   * Get all feedbacks for a case
   */
  @Get(':caseId')
  @CaseViewScoped() // F02 P3 tarama S11: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  async getAllFeedbacks(@Req() req: any, @Param('caseId') caseId: string) {
    return this.feedback.getAllFeedbacks(caseId, tenantScopeFromRequestUser(req.user));
  }

  /**
   * Get callback history for a case
   */
  @Get(':caseId/callbacks')
  @CaseViewScoped() // F02 P3 tarama S11: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  async getCallbackHistory(@Req() req: any, @Param('caseId') caseId: string) {
    return this.feedback.getCallbackHistory(caseId, tenantScopeFromRequestUser(req.user));
  }

  /**
   * Get last global action status
   */
  @Get(':caseId/last')
  @CaseViewScoped() // F02 P3 tarama S11: dosya görünüm kapsamı (bayrak açıkken; kapsam dışı / yok 404)
  async getLastGlobalStatus(@Req() req: any, @Param('caseId') caseId: string) {
    return this.feedback.getLastGlobalStatus(caseId, tenantScopeFromRequestUser(req.user));
  }
}

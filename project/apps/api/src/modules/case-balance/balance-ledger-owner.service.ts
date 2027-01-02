import { ConflictException, Injectable, NotFoundException, OnModuleInit, Optional } from '@nestjs/common';
import { Prisma, type OfficeApprovalRequest } from '@prisma/client';
import { limited } from '../../common/f03-boundary';
import { readOnlyRefusal } from '../../common/f03-read.guard';
import { PrismaService } from '@/prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { CaseViewScopeService, requireCaseViewScope } from '../case/case-view-scope.service';
import { assertCaseBalanceExpensesVisible } from '../client-settlement/expense-visibility';
import { withdrawExpenseMessage } from '../client-notification/held-client-message-withdrawal';
import { sharedCaseAdvanceRefusal } from '../client-settlement/shared-case-advance';
import { ledgerAssignRefusal, lockCaseOwnership } from '../client-statement/client-statement-case-ownership';
import {
  ADVANCE_OFFSET_SPLIT_ACTION_CODE, assertLedgerCorrectionCurrent, OFFICE_LOSS_ACTION_CODE, BALANCE_LEDGER_OWNER_ACTION_CODE, BALANCE_LEDGER_OWNER_TARGET_TYPE, ledgerCorrectionKey,
  ledgerCorrectionUnavailable, requireRequesterAuthority, type LedgerCorrectionIntent,
} from '../office-approval/ledger-correction-approval';
import { approvalRequestedMessage } from '../office-approval/office-approval-blocked-reason';
import { OfficeApprovalDomainSyncService } from '../office-approval/office-approval-domain-sync.service';
import { OfficeApprovalService } from '../office-approval/office-approval.service';
import { listAdvanceEvidence, requireAdvanceEvidence, requireNamedEvidence } from './advance-evidence';
import { advanceLimits, advanceNotes, lockCaseAdvance, ownerChangeImpact, ownerChangeNote, ownerChangeOthersNote, type OwnerChangeImpact } from './advance-sufficiency';
import { advanceClientNames, assertAdvanceActor, clientSelectionRequired, correctableClient, isAdvanceActor, requireDetachedPeriod, requireLinkedClient } from './balance-ledger-owner';
import { assertClientFinanceVisibleInTx } from '../work-scope-permission/second-finance-approver';
import { readCaseAdvance } from './case-advance-reader';
import type { AssignBalanceLedgerOwnerDto } from './balance-ledger-owner.dto';

const changed = () =>
  new ConflictException({ code: 'BALANCE_LEDGER_OWNER_CHANGED', message: 'Hareketin sahip kaydı bu arada değişti. Listeyi yenileyip güncel kayıtla yeniden deneyin.' });

interface OwnerIntent extends LedgerCorrectionIntent {
  readonly clientId: string;
  readonly reason: string;
  readonly documentId: string;
  readonly supersedesId: string | null;
  readonly unattributedOffset: boolean;
  /** Yeni müvekkil dosyadan ayrılmış mı (S9-23)? */
  readonly detached: boolean;
  /** Yalnız ayrılmış müvekkilde yazılır (soru 12-A). */
  readonly clientNamedInDocument?: boolean;
  readonly supportingDocumentId?: string | null;
  /** Eski (varsa) ve yeni sahibin önce / sonra avansı; onayda aynı olmalıdır (A2). */
  readonly impact: readonly OwnerChangeImpact[];
}

/** Evrak kimliği ekrana yazılmaz; eski serbest metin başvurular olduğu gibi kalır. */
const EVIDENCE_ID = /^c[a-z0-9]{24}$/;

/**
 * Avans hareketlerinin sahip durumu ve belgeli atama (FINAL R04 K2-A). Atama belge + farklı ikinci kişiyle yazılır (R06b S13). Defter satırına, bakiyeye, yevmiyeye ve üretilmiş ekstrelere
 * yazmaz. Otomatik ya da toplu atama yolu yoktur.
 */
@Injectable()
export class BalanceLedgerOwnerService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @Optional() private readonly officeApproval?: OfficeApprovalService,
    @Optional() private readonly domainSync?: OfficeApprovalDomainSyncService,
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
  ) {}

  onModuleInit(): void {
    this.domainSync?.registerLedgerCorrectionHandler(BALANCE_LEDGER_OWNER_ACTION_CODE, (tx, req) => this.applyApproved(tx, req));
  }

  /**
   * Ortak dosyada `clientId` verilirse yanıt o müvekkile daralır: öteki müvekkilin adı, hareketi, tutarı ve notu yer almaz (K-8).
   * Verilmezse bütün hareketler gelir; onu yalnız sahip atayabilen mali yetkili alır. Tek müvekkilli dosya değişmez.
   * Caller: CaseBalanceController.getOwnership → GET /cases/:caseId/balance/ownership.
   */
  async list(tenantId: string, caseId: string, userId: string, clientId?: string) {
    if (limited) throw readOnlyRefusal(); // kısıtlı profilin sahip tablosunu okuma hakkı yoktur
    const { balance, ownership } = await this.load(this.prisma, tenantId, caseId);
    const only = clientId === undefined ? undefined : requireLinkedClient(ownership, clientId);
    const selectionRequired = clientSelectionRequired(ownership);
    const canWrite = await isAdvanceActor(this.prisma, tenantId, userId);
    if (selectionRequired && !only && !canWrite) throw sharedCaseAdvanceRefusal();
    const narrowed = selectionRequired && !!only;
    const allRows = balance
      ? await this.prisma.balanceLedger.findMany({
          where: { tenantId, caseBalanceId: balance.id },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: {
            id: true, type: true, entryKind: true, amount: true, currency: true, description: true, createdAt: true,
            offsetSplit: { select: { closedAmount: true, freeAmount: true, reason: true, documentRef: true, supportingDocumentRef: true, createdAt: true } },
            owners: { orderBy: { version: 'desc' }, select: { id: true, clientId: true, basis: true, version: true, reason: true, documentRef: true, createdById: true, createdAt: true } },
          },
        })
      : [];
    const ownerById = new Map(ownership.ledger.map((row) => [row.id, row]));
    const rows = narrowed
      ? allRows.filter((row) => ownerById.get(row.id)?.clientId === only).map((row) => ({ ...row, owners: row.owners.filter((owner) => owner.clientId === only) }))
      : allRows;
    const clientIds = narrowed ? new Set([only]) : new Set([...ownership.namedClientIds, ...ownership.ledger.flatMap((row) => row.clientId ?? []), ...rows.flatMap((row) => row.owners.map((o) => o.clientId))]);
    const clients = await advanceClientNames(this.prisma, tenantId, [...clientIds]);
    // Daraltılmış yanıtta atama yapılmaz: evrak adı öteki müvekkili anlatabileceği için dosya evrakı da gelmez (K-8).
    const documents = canWrite && !narrowed ? await listAdvanceEvidence(this.prisma, { tenantId, caseId, userId }) : [];
    const titles = new Map(documents.map((document) => [document.id, document.title]));
    const documentLabel = (ref: string | null) => ref && (titles.get(ref) ?? (EVIDENCE_ID.test(ref) ? 'Dosyada kayıtlı evrak' : ref));
    const waiting = canWrite ? await this.prisma.officeApprovalRequest.findMany({
      where: { tenantId, actionCode: { in: [BALANCE_LEDGER_OWNER_ACTION_CODE, ADVANCE_OFFSET_SPLIT_ACTION_CODE] }, status: 'PENDING_APPROVAL', targetRef: { in: rows.map((row) => row.id) } },
      select: { targetRef: true, actionCode: true },
    }) : [];
    const pendingOf = (actionCode: string) => new Set(waiting.filter((request) => request.actionCode === actionCode).map((request) => request.targetRef));
    const pending = pendingOf(BALANCE_LEDGER_OWNER_ACTION_CODE);
    const splitPending = pendingOf(ADVANCE_OFFSET_SPLIT_ACTION_CODE);
    /** Mahsup hâlâ incelemede mi: ayrılmamış ya da tahsilatı iptal edildiği için serbest kısmı kullanılamıyor. */
    const inReview = (id: string) => ownership.dispositionOffsetIds.has(id) && !ownership.offsetSplits.has(id);
    /** Karar 20: gider sınırıyla AYNI hesap. Ortak dosya değilse, hesap yoksa ya da toplam üretilemiyorsa alan yazılmaz. */
    const availableAdvance = (clientId: string) => {
      const limits = selectionRequired && balance && ownership.linkedClientIds.has(clientId) ? advanceLimits(ownership, clientId, balance) : null;
      if (!limits) return {};
      const availableAdvanceNote = limits.own && advanceNotes(limits.own);
      return { availableAdvance: limits.available.toFixed(2), ...(availableAdvanceNote ? { availableAdvanceNote } : {}) };
    };
    /** Müvekkilin mahsup toplamı (S7, K-5): kullanılabilir avansa eklenmez. Hesabınkinden farklı para birimindeki satır toplanmaz. */
    const offsetInReview = (clientId: string) => {
      const total = rows
        .filter((row) => inReview(row.id) && ownerById.get(row.id)?.clientId === clientId && row.currency === balance?.currency)
        .reduce((sum, row) => sum.plus(row.amount), new Prisma.Decimal(0));
      return total.gt(0) ? { offsetInReview: total.toFixed(2) } : {};
    };
    // Sahibi belirsiz net eksik (K-1): bugünkü gibi her müvekkilden ayrılır, "incelemede" diye ayrıca gösterilir.
    const [someClient] = ownership.linkedClientIds;
    // Soru 64 (A): farkı düzeltebilen kişi bütün hareketlerin görünümünde görür.
    const difference = canWrite && !narrowed && balance ? ownership.balanceDifference(balance) : null;
    // S33 (A): büronun üstlendiği eksikler ve bekleyen talebi aynı görünümde; kayıt yoksa alan yazılmaz.
    const losses = canWrite && !narrowed ? await this.prisma.officeLoss.findMany({ where: { tenantId, caseId }, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }] }) : [];
    const lossPending = canWrite && !narrowed && balance ? await this.prisma.officeApprovalRequest.count({
      where: { tenantId, actionCode: OFFICE_LOSS_ACTION_CODE, status: 'PENDING_APPROVAL', targetRef: balance.id },
    }) : 0;
    const shortfall = selectionRequired && balance && someClient ? advanceLimits(ownership, someClient, balance)?.own?.unassignedShortfall : undefined;
    return {
      caseId,
      selectionRequired,
      /** Yalnız seçilen müvekkilin hareketleri: sahip belirleme ve düzeltme bütün hareketlerde yapılır. */
      ...(narrowed ? { narrowed } : {}),
      ...(shortfall?.gt(0) ? { unownedShortfall: shortfall.toFixed(2) } : {}),
      ...(difference && !difference.isZero() ? { balanceDifference: difference.toFixed(2) } : {}),
      ...(lossPending ? { officeLossPending: lossPending } : {}),
      ...(losses.length ? { officeLosses: losses.map((row) => ({
        id: row.id, amount: row.amount.toFixed(2), currency: row.currency, reason: row.reason, documentRef: documentLabel(row.documentRef), createdAt: row.createdAt,
      })) } : {}),
      /** Ekran yazım girişlerini buna göre gösterir; yetkiyi yazım uçları ayrıca uygular. */
      canWrite,
      /** Atamada seçilebilecek dayanak evrak; yalnız yazım yetkilisine gelir. */
      documents,
      clients: [...clients].map(([id, name]) => ({
        id,
        name,
        linked: ownership.linkedClientIds.has(id),
        /** Dosyadan ayrılmış ama bu dosyada kayıtlı izi var: yalnız belgeli düzeltmede seçilebilir. */
        detached: !ownership.linkedClientIds.has(id) && ownership.namedClientIds.has(id),
        ...availableAdvance(id),
        ...offsetInReview(id),
      })),
      rows: rows.map(({ owners, offsetSplit, ...row }) => {
        // İki okuma arasında yazılmış satır bir sonraki yenilemede çözülür; o ana kadar atanamaz.
        const owner = ownerById.get(row.id) ?? { state: 'SOURCE_UNVERIFIED' as const, clientId: null };
        const correctable = !narrowed && (owner.state === 'RECORDED' || owner.state === 'UNDETERMINED');
        const issue = correctable ? ownership.assignmentIssue(row.id) : null;
        return {
          ...row, state: owner.state, clientId: owner.clientId, assignable: correctable && !issue,
          ...(issue ? { assignRefusal: ledgerAssignRefusal(issue) } : {}),
          unattributedOffset: ownership.unattributedOffsetIds.has(row.id), pendingApproval: pending.has(row.id),
          ...(inReview(row.id) ? {
            offsetInReview: true, splitPending: splitPending.has(row.id),
            splittable: canWrite && !narrowed && !!owner.clientId && !ownership.voidedOffsetIds.has(row.id),
          } : {}),
          ...(offsetSplit ? { offsetSplit: {
            closedAmount: offsetSplit.closedAmount.toFixed(2), freeAmount: offsetSplit.freeAmount.toFixed(2), reason: offsetSplit.reason, createdAt: offsetSplit.createdAt,
            documentRef: documentLabel(offsetSplit.documentRef), supportingDocumentRef: documentLabel(offsetSplit.supportingDocumentRef), voided: ownership.voidedOffsetIds.has(row.id),
          } } : {}),
          history: owners.map((record) => ({ ...record, documentRef: documentLabel(record.documentRef) })),
        };
      }),
    };
  }

  /**
   * Düzeltmenin iki müvekkile etkisi; kayıt yazmaz, talep açmaz (R06b A2).
   * Caller: CaseBalanceController.previewOwner → GET /cases/:caseId/balance/ledger/:ledgerId/owner/preview.
   */
  async preview(tenantId: string, caseId: string, ledgerId: string, clientId: unknown, userId: string) {
    if (limited) throw readOnlyRefusal();
    await assertAdvanceActor(this.prisma, tenantId, userId);
    const { impact, movement, names, othersNote } = await this.target(this.prisma, tenantId, caseId, ledgerId, clientId);
    return {
      currency: movement.currency, clients: impact.map((row) => ({ ...row, name: names.get(row.clientId)! })),
      ...(othersNote ? { othersNote } : {}), note: [ownerChangeNote(impact, names, movement.currency), othersNote].filter(Boolean).join(' '),
    };
  }

  /**
   * Belgeli atama / düzeltme TALEBİ: bütün denetimler burada da koşar, hiçbir sahip kaydı yazılmaz; ikinci kişi onaylayınca yazılır.
   * Caller: CaseBalanceController.assignOwner → POST /cases/:caseId/balance/ledger/:ledgerId/owner.
   */
  async assign(tenantId: string, caseId: string, ledgerId: string, dto: AssignBalanceLedgerOwnerDto, userId: string) {
    if (!this.officeApproval) throw ledgerCorrectionUnavailable();
    const officeApproval = this.officeApproval;
    return this.prisma.$transaction(async (tx) => {
      await assertClientFinanceVisibleInTx(tx, tenantId, userId, { cases: { id: caseId } }); // Soru 17 (B): kapıdan sonra geri alınan izin burada görülür
      const { intent, note } = await this.prepare(tx, tenantId, caseId, ledgerId, dto, userId);
      const request = await officeApproval.createPendingRequestInTransaction({
        tenantId, actionCode: BALANCE_LEDGER_OWNER_ACTION_CODE, targetType: BALANCE_LEDGER_OWNER_TARGET_TYPE, targetRef: ledgerId, requesterUserId: userId,
        savedIntent: intent, reason: dto.reason, idempotencyKey: ledgerCorrectionKey(BALANCE_LEDGER_OWNER_ACTION_CODE, ledgerId, intent),
      }, tx);
      return { status: 'PENDING_APPROVAL' as const, officeApprovalRequestId: request.id, balanceLedgerId: ledgerId, message: `${note} ${approvalRequestedMessage(request)}` };
    });
  }

  /**
   * Onaylanan atama: talep edenin yetkisi ve dosya kapsamı, hareketin durumu, önceki kayıt, müvekkil bağı ve evrak karar işleminde
   * yeniden denetlenir; değişen talep yazılmaz. Caller: OfficeApprovalDomainSyncService (onModuleInit kaydı).
   */
  private async applyApproved(tx: Prisma.TransactionClient, req: OfficeApprovalRequest): Promise<void> {
    const saved = req.savedIntent as unknown as OwnerIntent;
    const { tenantId, targetRef: ledgerId, requesterUserId: userId } = req;
    await requireRequesterAuthority(async () => {
      await assertAdvanceActor(tx, tenantId, userId);
      await requireCaseViewScope(this.caseViewScope)?.assertCaseVisible(tenantId, userId, saved.caseId);
      await assertCaseBalanceExpensesVisible(tx, this.caseViewScope, tenantId, userId, saved.caseId); // Y-76: talepteki kapı onayda da aranır
    });
    const { intent, createdAt, current } = await this.prepare(tx, tenantId, saved.caseId, ledgerId, {
      clientId: saved.clientId, reason: saved.reason, documentRef: saved.documentId, offsetReviewed: saved.unattributedOffset,
      ...(saved.supersedesId ? { supersedesId: saved.supersedesId } : {}),
      ...(saved.detached ? { clientNamedInDocument: saved.clientNamedInDocument, supportingDocumentRef: saved.supportingDocumentId ?? undefined } : {}),
    }, userId);
    assertLedgerCorrectionCurrent(req, intent);
    const { caseId, clientId, reason, documentId } = intent;
    const created = await tx.balanceLedgerOwner.create({
      data: {
        tenantId, balanceLedgerId: ledgerId, clientId, basis: 'DOCUMENTED', version: (current?.version ?? 0) + 1, supersedesId: current?.id ?? null,
        reason, documentRef: documentId, createdById: userId, createdAt,
      },
    }).catch((error: unknown) => {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw changed();
      throw error;
    });
    await withdrawExpenseMessage(tx, tenantId, ledgerId, clientId);
    await this.audit.logInTransaction(tx, {
      tenantId,
      userId,
      action: current ? 'BALANCE_LEDGER_OWNER_CORRECTED' : 'BALANCE_LEDGER_OWNER_ASSIGNED',
      entityType: 'BalanceLedgerOwner',
      entityId: created.id,
      description: current ? 'Avans hareketinin müvekkili belgeyle düzeltildi' : 'Avans hareketinin müvekkili belgeyle belirlendi',
      metadata: {
        caseId, balanceLedgerId: ledgerId, clientId, previousClientId: current?.clientId ?? null, version: created.version, reason, documentRef: documentId,
        officeApprovalRequestId: req.id, approvedById: req.approverUserId, impact: intent.impact,
        ...(intent.detached ? { clientNamedInDocument: intent.clientNamedInDocument, supportingDocumentRef: intent.supportingDocumentId } : {}),
      },
    });
  }

  /** Atamanın kilitleri ve denetimleri; talep ve onay AYNI yoldan geçer. Hiçbir şey yazmaz. */
  private async prepare(tx: Prisma.TransactionClient, tenantId: string, caseId: string, ledgerId: string, dto: AssignBalanceLedgerOwnerDto, userId: string) {
    await assertAdvanceActor(tx, tenantId, userId);
    // Önce dosya: üretilmekte olan dosya ekstresi bu atamayı ya görür ya da ondan önceki tarihi taşır (K3-A).
    const createdAt = await lockCaseOwnership(tx, tenantId, caseId);
    // Aynı satırın atamaları sıraya girer; (satır, sürüm) tekilliği son savunmadır.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`balance-ledger-owner|${tenantId}|${ledgerId}`}, 0))`;
    // Sahip değişince müvekkilin kullanılabilir avansı da değişir: eş zamanlı gider ya eski ya yeni sahipliği bütün olarak görür.
    await lockCaseAdvance(tx, tenantId, caseId);
    const { ownership, movement, clientId, detached, current, impact, names, othersNote } = await this.target(tx, tenantId, caseId, ledgerId, dto.clientId);
    const unattributedOffset = ownership.unattributedOffsetIds.has(ledgerId);
    if (unattributedOffset && dto.offsetReviewed !== true) {
      throw new ConflictException({
        code: 'BALANCE_LEDGER_OWNER_OFFSET_REVIEW_REQUIRED',
        message: 'Bu eski mahsubun hangi müvekkile ait olduğu dağıtım kaydında yazmıyor; öteki hareketlerle birlikte atanamaz. Dağıtım kaydını ayrıca inceleyip bunu belirterek yeniden gönderin.',
      });
    }
    if (detached) requireDetachedPeriod(dto.reason);
    if ((dto.supersedesId ?? null) !== (current?.id ?? null)) throw changed();
    if (current?.clientId === clientId) {
      throw new ConflictException({ code: 'BALANCE_LEDGER_OWNER_UNCHANGED', message: 'Hareket zaten bu müvekkile kayıtlı.' });
    }
    // Yeni ya da önceki sahibin dekontu dayanaktır; ilgisiz müvekkilinki kabul edilmez ve varlığı söylenmez.
    const scope = { tenantId, caseId, userId, clientIds: [clientId, ...(current ? [current.clientId] : [])] };
    const { document, supporting } = detached ? await requireNamedEvidence(tx, scope, dto) : { document: await requireAdvanceEvidence(tx, scope, dto.documentRef), supporting: null };
    const intent: OwnerIntent = {
      version: 'BALANCE_LEDGER_OWNER_V1', caseId, balanceLedgerId: ledgerId, clientId, previousClientId: current?.clientId ?? null, supersedesId: current?.id ?? null,
      amount: movement.amount.toFixed(2), currency: movement.currency, movementDate: movement.createdAt.toISOString(), unattributedOffset, detached, impact,
      reason: dto.reason, documentId: document.id,
      ...(detached ? { clientNamedInDocument: dto.clientNamedInDocument, supportingDocumentId: supporting?.id ?? null } : {}),
      display: { clientName: names.get(clientId)!, previousClientName: (current && names.get(current.clientId)) ?? null, documentTitle: document.title, ...(supporting ? { supportingDocumentTitle: supporting.title } : {}) },
    };
    return { intent, createdAt, current, note: [ownerChangeNote(impact, names, movement.currency), othersNote].filter(Boolean).join(' ') };
  }

  /** Atanabilir hareket, seçilen müvekkil, geçerli sahip kaydı ve değişikliğin etkisi; yalnız okur. Callers: prepare(), preview(). */
  private async target(tx: Prisma.TransactionClient, tenantId: string, caseId: string, ledgerId: string, selected: unknown) {
    const { balance, ownership } = await this.load(tx, tenantId, caseId);
    const row = ownership.ledger.find((entry) => entry.id === ledgerId);
    const movement = row && balance && (await tx.balanceLedger.findFirst({
      where: { id: ledgerId, tenantId, caseBalanceId: balance.id }, select: { amount: true, currency: true, createdAt: true },
    }));
    if (!row || !movement) throw new NotFoundException('Avans hareketi bulunamadı');
    if (row.state !== 'RECORDED' && row.state !== 'UNDETERMINED') {
      throw new ConflictException({
        code: 'BALANCE_LEDGER_OWNER_NOT_ASSIGNABLE',
        message: row.state === 'DERIVED'
          ? 'Bu hareketin müvekkili bağlı olduğu kayıttan (ödeme, masraf talebi ya da dağıtım) belirlenir; elle atanamaz.'
          : 'Bu hareketin bağlı olduğu kayıt bulunamıyor ya da çelişiyor; elle atanamaz.',
      });
    }
    const { clientId, detached } = correctableClient(ownership, selected);
    // S9 (22): ekstreyi durduran kaynak evrakla da sahiplendirilmez; kaydı bilinen satır başka müvekkile yazılmaz.
    const issue = ownership.assignmentIssue(ledgerId, clientId);
    if (issue) throw new ConflictException({ code: 'BALANCE_LEDGER_OWNER_NOT_ASSIGNABLE', message: ledgerAssignRefusal(issue) });
    const current = await tx.balanceLedgerOwner.findFirst({ where: { tenantId, balanceLedgerId: ledgerId }, orderBy: { version: 'desc' } });
    const from = current && current.clientId !== clientId ? current.clientId : null;
    const impact = ownerChangeImpact(ownership, ledgerId, from, clientId, balance);
    const names = await advanceClientNames(tx, tenantId, impact.map((entry) => entry.clientId));
    const othersNote = ownerChangeOthersNote(ownership, ledgerId, impact, clientId, balance);
    return { ownership, movement, clientId, detached, current, impact, names, othersNote };
  }

  /** Talep ve onay (işlem içi) hesap satırını kilitler; liste ve önizleme tek görüntü okur (M-1). */
  private async load(db: Prisma.TransactionClient, tenantId: string, caseId: string) {
    const { account: balance, ownership } = await readCaseAdvance(db, { tenantId, caseId, lock: db !== this.prisma });
    if (!ownership) throw new NotFoundException('Dava bulunamadı');
    return { balance, ownership };
  }
}

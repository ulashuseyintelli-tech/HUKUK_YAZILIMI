/**
 * TM3 M2 + S8-B FAZ-0 — DispositionPostingService (recommend/approve/post onay yaşam döngüsü).
 *
 * Başarı kriteri (Ulaş):
 *  - recommend: line validasyonu (sum==total, HELD yasak, CLUSTER caseClientId, foreign reddi) + finansal etki YOK + P4 talebi.
 *  - approve: yalnız PARTNER/yetkili (isApproverEligible) + P4.approve (4-göz); finansal etki YOK.
 *  - post: yalnız PARTNER/yetkili + DISTRIBUTION_APPROVED + APPROVED P4; OFFSET→BalanceLedger CREDIT korelasyonlu (finansal etki burada).
 *  - non-APPROVED post reddedilir; capability'siz approve/post reddedilir.
 */
import { NotFoundException, BadRequestException, ForbiddenException, ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { DispositionPostingService } from '../disposition-posting.service';
import { syntheticPeople } from '../../office-approval/__tests__/synthetic-tckn.fixture';
import { lockKeys, withFakeFinance } from '../../../../test/finance-access-tx';

const D = (n: number) => new Prisma.Decimal(n);

const DISP_HELD = {
  id: 'd1', collectionId: 'col1', caseId: 'case1', beneficiaryScope: 'SINGLE_CASE_CLIENT',
  caseClientId: 'cc-A', totalAmount: D(100), currency: 'TRY', status: 'HELD_PENDING_DISTRIBUTION',
  approvalRequestId: null, approvedById: null, manualReversalRequiredAt: null,
};
const DISP_RECOMMENDED = { ...DISP_HELD, status: 'DISTRIBUTION_RECOMMENDED', approvalRequestId: 'appr-1' };
const DISP_APPROVED = { ...DISP_HELD, status: 'DISTRIBUTION_APPROVED', approvalRequestId: 'appr-1', approvedById: 'u2' };

function buildApproval(opts: { eligible?: boolean; requestId?: string } = {}) {
  return {
    createPendingRequestInTransaction: jest.fn().mockResolvedValue({ id: opts.requestId ?? 'appr-1' }),
    approve: jest.fn().mockResolvedValue({}),
    isApproverEligible: jest.fn().mockResolvedValue(opts.eligible ?? true),
    // B4+B10: transaction içindeki yetkili kontrol (kilit + VIEWER reddi + yüklem) — gerçek davranışı
    // office-approval-execution-authority spec'leri sınar; burada iş mantığı için geçer.
    assertApproverExecutionAuthorityInTx: jest.fn().mockResolvedValue(undefined),
    markExecutionSucceeded: jest.fn().mockResolvedValue({}),
  } as any;
}

const DEFAULT_ELIGIBLE_USER = { isActive: true, tenantId: 't1', lawyer: { id: 'lw-1' }, staffMember: null };

const DEFAULT_EXPENSE_REQUEST = { totalAmount: D(50), paidTotal: D(0), currency: 'TRY', status: 'SENT', expenseApprovalStatus: 'APPROVED', clientId: 'client-A' };

function buildPrisma(opts: { disp?: any; col?: any; validCaseClients?: any[]; lines?: any[]; approval?: any; expenseRequest?: any; expenseRequests?: Record<string, any>; user?: any; allocationHold?: any; reservations?: any[] } = {}) {
  const caseClients = opts.validCaseClients ?? [{ id: 'cc-A', clientId: 'client-A' }];
  const tx = {
    // F06 R03 PR-4: post() içindeki alacaklı–müvekkil eşleşmesi (etkin alacaklının müvekkili)
    caseClient: { findFirst: jest.fn().mockImplementation(async ({ where }: any) => caseClients.find((row) => row.id === where.id) ?? null) },
    $executeRaw: jest.fn().mockResolvedValue(1), // ROLL-001: pg_advisory_xact_lock
    // F04: assertCollectionConfirmedForUpdate() -> SELECT ... FOR UPDATE (kilitli Collection okumasi).
    // Kilitli okuma, transaction disindaki `collection.findFirst` ile AYNI fixture'i yansitir.
    $queryRaw: jest.fn().mockImplementation(async (strings: TemplateStringsArray) => {
      if (strings.join('?').includes('share."caseClientId"')) return []; // bağı silinmiş alacaklı payı yok
      const col = opts.col === undefined ? { status: 'CONFIRMED' } : opts.col;
      return col ? [{ status: col.status }] : [];
    }),
    collectionDispositionLine: {
      deleteMany: jest.fn().mockResolvedValue({}),
      create: jest.fn().mockImplementation(({ data }: any) => Promise.resolve({ id: `line-${data.type}` })),
    },
    collectionDisposition: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    caseBalance: { findFirst: jest.fn().mockResolvedValue({ id: 'cb-1', currency: 'TRY' }), create: jest.fn().mockResolvedValue({ id: 'cb-new' }) },
    balanceLedger: { create: jest.fn().mockResolvedValue({}) },
    // FAZ-1b reimbursement application + tx-içi expenseRequest doğrulaması
    expenseRequest: { findFirst: jest.fn().mockResolvedValue(opts.expenseRequest === undefined ? DEFAULT_EXPENSE_REQUEST : opts.expenseRequest) },
    collectionDispositionExpenseApplication: {
      create: jest.fn().mockImplementation(({ data }: any) => Promise.resolve({
        id: 'app-1',
        caseId: data.caseId,
        expenseRequestId: data.expenseRequestId,
        collectionDispositionId: data.collectionDispositionId,
        collectionDispositionLineId: data.collectionDispositionLineId,
        kind: data.kind,
        amount: data.amount,
        currency: data.currency,
        reimbursementScope: data.reimbursementScope,
        reversesApplicationId: data.reversesApplicationId ?? null,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        createdById: data.createdById ?? null,
      })),
    },
    accountingJournalEntry: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: 'journal-1', _count: { lines: 2 } }),
    },
  };
  const prisma: any = {
    collectionDisposition: {
      findFirst: jest.fn().mockResolvedValue(opts.disp === undefined ? DISP_HELD : opts.disp),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    collection: { findFirst: jest.fn().mockResolvedValue(opts.col === undefined ? { status: 'CONFIRMED' } : opts.col) },
    // K3-L: mahsubu bekletilen tahsilat (HELD) dağıtıma kapalı; varsayılan bekletme yok
    collectionAllocationHold: { findFirst: jest.fn().mockResolvedValue(opts.allocationHold ?? null) },
    caseClient: { findMany: jest.fn().mockResolvedValue(caseClients) },
    // F06 R03 PR-4: recommend() iade doğrulaması — istenen her kimlik için talep (expenseRequests[id] === null → bulunamadı)
    expenseRequest: {
      findMany: jest.fn().mockImplementation(async ({ where }: any) =>
        (where.id.in as string[]).flatMap((id) => {
          const row = opts.expenseRequests && id in opts.expenseRequests ? opts.expenseRequests[id] : (opts.expenseRequest ?? DEFAULT_EXPENSE_REQUEST);
          return row ? [{ id, ...row }] : [];
        })),
    },
    collectionDispositionLine: {
      findMany: jest.fn().mockResolvedValue(opts.lines ?? []),
      // açık (post edilmemiş) başka dağıtımların aynı talebe ayırdığı tutar — varsayılan: ayrılmış tutar yok
      groupBy: jest.fn().mockResolvedValue(opts.reservations ?? []),
    },
    officeApprovalRequest: { findFirst: jest.fn().mockResolvedValue(opts.approval === undefined ? { status: 'APPROVED', approverUserId: 'u-onay', decidedAt: new Date() } : opts.approval) },
    user: { findUnique: jest.fn().mockResolvedValue(opts.user === undefined ? DEFAULT_ELIGIBLE_USER : opts.user) },
    $transaction: jest.fn().mockImplementation(async (cb: any) => cb(tx)),
  };
  // Y-56: öneri, hedef talepleri ortak kilit altında (işlem içinde) aynı kaynaktan yeniden okur.
  Object.assign(tx.expenseRequest, { findMany: prisma.expenseRequest.findMany, count: jest.fn(async ({ where }: any) => (JSON.stringify(where).includes('"client-A"') ? 1 : 0)) }); // Y-81: kalan tutarı ret iletisinde yalnız izinli kişi görür
  Object.assign(tx.caseClient, { findMany: prisma.caseClient.findMany });
  Object.assign(tx.collectionDispositionLine, { groupBy: prisma.collectionDispositionLine.groupBy });
  // Öneri ve işleme, dosyanın müvekkil mali iznini işlemin içinde yeniden okur: izin yalnız bu testlerin yetkili kişilerinindir.
  // Karar soru 51 (B): kayıtlı onayı veren kişi iki mali yetkiliden biridir (varsayılan onaylayan `u-onay`).
  Object.assign(tx, { user: { findFirst: jest.fn(async ({ where }: any) => ({ id: where.id })), findUnique: jest.fn(syntheticPeople('t1')) } });
  withFakeFinance(tx, { tenantId: 't1', manager: 'u-sahip', second: 'u-onay', views: Object.fromEntries(['u1', 'u2', 'u3', 'u9', 'u-prep', 'u-muhasebe', 'u-lawyer'].map((id) => [id, ['client-A']])) },
    [{ id: 'case1', tenantId: 't1', clientId: 'client-A' }]);
  // Dağıtım ekranının mesaj kapsamı aynı izni işlemden önce okur.
  Object.assign(prisma.user, { findFirst: (tx as any).user.findFirst });
  Object.assign(prisma, { permissionGrant: (tx as any).permissionGrant, case: (tx as any).case, $queryRaw: jest.fn().mockResolvedValue([]) });
  return { prisma, tx };
}
function buildReadService(remaining?: any) {
  return { computeExpenseRemaining: jest.fn().mockResolvedValue(remaining ?? D(1000000)) } as any;
}
const svc = (p: any, a?: any, r?: any, writer?: any) => new DispositionPostingService(p, a ?? buildApproval(), r ?? buildReadService(), undefined, undefined, writer);

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ recommend â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
describe('DispositionPostingService.recommend', () => {
  it('K3-L: mahsubu bekletilen tahsilat (CollectionAllocationHold HELD) önerilemez → 409 COLLECTION_ALLOCATION_HELD, yazma yok', async () => {
    const { prisma, tx } = buildPrisma({ allocationHold: { id: 'hold-1', holdReason: 'ON_BEHALF_DEBTOR_REQUIRED' } });
    const approval = buildApproval();
    await expect(
      svc(prisma, approval).recommend('t1', 'disp-1', { lines: [{ type: 'CLIENT_PROCEEDS', amount: 1000 }] } as any, { userId: 'u-prep' }),
    ).rejects.toMatchObject({ response: { code: 'COLLECTION_ALLOCATION_HELD' } });
    expect(prisma.collectionAllocationHold.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { collectionId: DISP_HELD.collectionId, status: 'HELD' } }),
    );
    expect(tx.collectionDispositionLine.create).not.toHaveBeenCalled();
    expect(approval.createPendingRequestInTransaction).not.toHaveBeenCalled();
  });

  it('SINGLE happy: sum==total → RECOMMENDED + lines + caseClientId inherit + P4 talebi (finansal etki YOK)', async () => {
    const { prisma, tx } = buildPrisma();
    const approval = buildApproval();
    const res = await svc(prisma, approval).recommend('t1', 'd1', { lines: [{ type: 'CLIENT_PAYABLE', amount: '100' }] }, { userId: 'u1' });

    expect(res.recommended).toBe(true);
    expect(res.approvalRequestId).toBe('appr-1');
    expect(approval.createPendingRequestInTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ actionCode: 'COLLECTION_DISPOSITION_POST', targetRef: 'd1', requesterUserId: 'u1' }), tx,
    );
    const pendingArg = approval.createPendingRequestInTransaction.mock.calls[0][0];
    expect(pendingArg.reason).toContain('Dagitim kesinlesmeden once yetkili onayi gerekir.');
    expect(pendingArg.idempotencyKey).toBe('collection-disposition-recommend:d1');
    expect(pendingArg.savedIntent).toEqual(expect.objectContaining({
      version: 'S9H_COLLECTION_DISPOSITION_POST_INTENT_V1',
      risk: expect.objectContaining({ decision: 'REQUIRE_APPROVAL' }),
      visibility: expect.objectContaining({ detailRequiresServerSideMasking: true }),
    }));
    expect(JSON.stringify(pendingArg.savedIntent)).not.toContain('internalMessage');
    expect(tx.collectionDispositionLine.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ type: 'CLIENT_PAYABLE', caseClientId: 'cc-A' }) }),
    );
    expect(tx.collectionDisposition.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'DISTRIBUTION_RECOMMENDED', recommendedById: 'u1', approvalRequestId: 'appr-1' }) }),
    );
    expect(tx.balanceLedger.create).not.toHaveBeenCalled(); // recommend'da finansal etki YOK
  });

  it('çok satırlı: auto-postable bucketlar + toplam==tahsilat', async () => {
    const { prisma, tx } = buildPrisma();
    const res = await svc(prisma).recommend('t1', 'd1', {
      lines: [
        { type: 'CLIENT_PAYABLE', amount: '10' }, { type: 'CLIENT_EXPENSE_REIMBURSEMENT', amount: '15', expenseRequestId: 'er-c' },
        { type: 'CONTRACTUAL_FEE_WITHHELD', amount: '20' }, { type: 'FIRM_EXPENSE_REIMBURSEMENT', amount: '5', expenseRequestId: 'er-f' },
        { type: 'OFFSET_CLIENT_ADVANCE', amount: '50' },
      ],
    }, { userId: 'u1' });
    expect(res.lineCount).toBe(5);
    expect(tx.collectionDispositionLine.create).toHaveBeenCalledTimes(5);
  });

  it('Q3: SINGLE scope fee (CONTRACTUAL_FEE_WITHHELD) caseClientId=null KALIR; CLIENT_PAYABLE cc-A alır', async () => {
    const { prisma, tx } = buildPrisma();
    await svc(prisma).recommend('t1', 'd1', {
      lines: [{ type: 'CONTRACTUAL_FEE_WITHHELD', amount: '30' }, { type: 'CLIENT_PAYABLE', amount: '70' }],
    }, { userId: 'u1' });
    const created = tx.collectionDispositionLine.create.mock.calls.map(
      ([a]: any[]) => ({ type: a.data.type, caseClientId: a.data.caseClientId }),
    );
    // Büro geliri client-attributed DEĞİL → SINGLE scope'ta dahi caseClientId null kalmalı (Q3).
    expect(created).toContainEqual({ type: 'CONTRACTUAL_FEE_WITHHELD', caseClientId: null });
    // Müvekkil payı client-attributed → tek-alacaklının caseClientId'sini devralır.
    expect(created).toContainEqual({ type: 'CLIENT_PAYABLE', caseClientId: 'cc-A' });
  });

  it('OTHER bucket -> MANUAL_REVIEW; OfficeApprovalRequest yaratılmaz ve transaction açılmaz', async () => {
    const { prisma } = buildPrisma();
    const approval = buildApproval();
    await expect(svc(prisma, approval).recommend('t1', 'd1', {
      lines: [{ type: 'CLIENT_PAYABLE', amount: '75' }, { type: 'OTHER', amount: '25' }],
    }, { userId: 'u1' })).rejects.toThrow(/manuel inceleme|OTHER/);
    expect(approval.createPendingRequestInTransaction).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
  it('sum < total → reject, $transaction açılmaz', async () => {
    const { prisma } = buildPrisma();
    await expect(svc(prisma).recommend('t1', 'd1', { lines: [{ type: 'CLIENT_PAYABLE', amount: '70' }] }, { userId: 'u1' })).rejects.toThrow(/eşit olmalı/);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('sum > total → reject', async () => {
    const { prisma } = buildPrisma();
    await expect(svc(prisma).recommend('t1', 'd1', { lines: [{ type: 'CLIENT_PAYABLE', amount: '120' }] }, { userId: 'u1' })).rejects.toThrow(/eşit olmalı/);
  });

  it('HELD_PENDING_DISTRIBUTION satır → reject', async () => {
    const { prisma } = buildPrisma();
    await expect(svc(prisma).recommend('t1', 'd1', { lines: [{ type: 'HELD_PENDING_DISTRIBUTION', amount: '100' }] }, { userId: 'u1' })).rejects.toThrow(/HELD_PENDING_DISTRIBUTION/);
  });

  it('CLUSTER CLIENT_PAYABLE caseClientId yoksa → reject', async () => {
    const { prisma } = buildPrisma({ disp: { ...DISP_HELD, beneficiaryScope: 'CASE_CREDITOR_CLUSTER', caseClientId: null } });
    await expect(svc(prisma).recommend('t1', 'd1', { lines: [{ type: 'CLIENT_PAYABLE', amount: '100' }] }, { userId: 'u1' })).rejects.toThrow(/caseClientId zorunlu/);
  });

  it('CLUSTER explicit caseClientId ile kabul', async () => {
    const { prisma, tx } = buildPrisma({ disp: { ...DISP_HELD, beneficiaryScope: 'CASE_CREDITOR_CLUSTER', caseClientId: null }, validCaseClients: [{ id: 'cc-A', clientId: 'client-A' }, { id: 'cc-B', clientId: 'client-A' }] });
    const res = await svc(prisma).recommend('t1', 'd1', {
      lines: [{ type: 'CLIENT_PAYABLE', amount: '70', caseClientId: 'cc-A' }, { type: 'CLIENT_EXPENSE_REIMBURSEMENT', amount: '30', caseClientId: 'cc-B', expenseRequestId: 'er-b' }],
    }, { userId: 'u1' });
    expect(res.lineCount).toBe(2);
    expect(tx.collectionDispositionLine.create.mock.calls.map(([a]: any[]) => a.data.caseClientId)).toEqual(['cc-A', 'cc-B']);
  });

  it('yabancı/uygunsuz caseClientId → reject', async () => {
    const { prisma } = buildPrisma({ disp: { ...DISP_HELD, beneficiaryScope: 'CASE_CREDITOR_CLUSTER', caseClientId: null }, validCaseClients: [] });
    await expect(svc(prisma).recommend('t1', 'd1', { lines: [{ type: 'CLIENT_PAYABLE', amount: '100', caseClientId: 'cc-FOREIGN' }] }, { userId: 'u1' })).rejects.toThrow(/geçersiz\/yabancı|uygun rolde/);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('disposition HELD değilse → reject', async () => {
    const { prisma } = buildPrisma({ disp: DISP_RECOMMENDED });
    await expect(svc(prisma).recommend('t1', 'd1', { lines: [{ type: 'CLIENT_PAYABLE', amount: '100' }] }, { userId: 'u1' })).rejects.toThrow(/HELD_PENDING_DISTRIBUTION önerilebilir/);
  });

  it('collection CONFIRMED değilse → reject', async () => {
    const { prisma } = buildPrisma({ col: { status: 'CANCELLED' } });
    await expect(svc(prisma).recommend('t1', 'd1', { lines: [{ type: 'CLIENT_PAYABLE', amount: '100' }] }, { userId: 'u1' })).rejects.toThrow(/posting yasak/);
  });

  it('disposition bulunamazsa → NotFound', async () => {
    const { prisma } = buildPrisma({ disp: null });
    await expect(svc(prisma).recommend('t1', 'd1', { lines: [{ type: 'CLIENT_PAYABLE', amount: '100' }] }, { userId: 'u1' })).rejects.toThrow(NotFoundException);
  });
});

describe('DispositionPostingService prepare-eligibility guard (MUHASEBE staff)', () => {
  it('MUHASEBE + canPrepareCollectionDisposition=true -> recommend() basarili', async () => {
    const { prisma } = buildPrisma({
      user: { isActive: true, tenantId: 't1', lawyer: null, staffMember: { staffType: 'MUHASEBE', canPrepareCollectionDisposition: true } },
    });
    const res = await svc(prisma).recommend('t1', 'd1', { lines: [{ type: 'CLIENT_PAYABLE', amount: '100' }] }, { userId: 'u-muhasebe' });
    expect(res.recommended).toBe(true);
  });

  it('SEKRETER staffType (canPrepareCollectionDisposition=true olsa dahi) -> ForbiddenException', async () => {
    const { prisma } = buildPrisma({
      user: { isActive: true, tenantId: 't1', lawyer: null, staffMember: { staffType: 'SEKRETER', canPrepareCollectionDisposition: true } },
    });
    await expect(
      svc(prisma).recommend('t1', 'd1', { lines: [{ type: 'CLIENT_PAYABLE', amount: '100' }] }, { userId: 'u-sekreter' }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('ARSIV staffType -> ForbiddenException', async () => {
    const { prisma } = buildPrisma({
      user: { isActive: true, tenantId: 't1', lawyer: null, staffMember: { staffType: 'ARSIV', canPrepareCollectionDisposition: true } },
    });
    await expect(
      svc(prisma).recommend('t1', 'd1', { lines: [{ type: 'CLIENT_PAYABLE', amount: '100' }] }, { userId: 'u-arsiv' }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('MUHASEBE + canPrepareCollectionDisposition=false -> ForbiddenException', async () => {
    const { prisma } = buildPrisma({
      user: { isActive: true, tenantId: 't1', lawyer: null, staffMember: { staffType: 'MUHASEBE', canPrepareCollectionDisposition: false } },
    });
    await expect(
      svc(prisma).recommend('t1', 'd1', { lines: [{ type: 'CLIENT_PAYABLE', amount: '100' }] }, { userId: 'u-muhasebe-2' }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('avukat (lawyer) -> recommend() degismeden basarili (regresyon-dogrulayan test)', async () => {
    const { prisma } = buildPrisma({
      user: { isActive: true, tenantId: 't1', lawyer: { id: 'lw-2' }, staffMember: null },
    });
    const res = await svc(prisma).recommend('t1', 'd1', { lines: [{ type: 'CLIENT_PAYABLE', amount: '100' }] }, { userId: 'u-lawyer' });
    expect(res.recommended).toBe(true);
  });

  it('MUHASEBE + canPrepareCollectionDisposition=true olsa dahi final-onay (approve/post) yetkisi VERILMEZ', async () => {
    // Bu yeni prepare-yetkisi, final-approval eligibility'sinden (OfficeApprovalService.isApproverEligible) tamamen
    // bagimsizdir. approve()/post() yalniz officeApproval.isApproverEligible'a bakar; buildApproval({ eligible: false })
    // ile mock'lanir -- user/staffMember guard'indan habersizdir.
    const { prisma: prismaApprove } = buildPrisma({ disp: DISP_RECOMMENDED });
    const approvalIneligible = buildApproval({ eligible: false });
    await expect(
      svc(prismaApprove, approvalIneligible).approve('t1', 'd1', { userId: 'u-muhasebe' }),
    ).rejects.toThrow(ForbiddenException);
    expect(approvalIneligible.approve).not.toHaveBeenCalled();

    const { prisma: prismaPost } = buildPrisma({ disp: DISP_APPROVED, lines: [{ id: 'l1', type: 'CLIENT_PAYABLE', amount: D(100), caseClientId: 'cc-A' }] });
    const approvalIneligible2 = buildApproval({ eligible: false });
    await expect(
      svc(prismaPost, approvalIneligible2).post('t1', 'd1', { userId: 'u-muhasebe' }),
    ).rejects.toThrow(ForbiddenException);
    expect(approvalIneligible2.markExecutionSucceeded).not.toHaveBeenCalled();
  });
});

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ approve â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
describe('DispositionPostingService.approve', () => {
  it('happy: eligible approver → DISTRIBUTION_APPROVED + P4.approve çağrılır (finansal etki YOK)', async () => {
    const { prisma } = buildPrisma({ disp: DISP_RECOMMENDED });
    const approval = buildApproval({ eligible: true });
    const res = await svc(prisma, approval).approve('t1', 'd1', { userId: 'u2' }, 'onaylandı');
    expect(res.approved).toBe(true);
    expect(approval.approve).toHaveBeenCalledWith('appr-1', 'u2', 'onaylandı');
    expect(prisma.collectionDisposition.updateMany).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled(); // finansal etki YOK; state sync P4 transaction'inda
  });

  it('capability olmayan kullanıcı → Forbidden, P4.approve çağrılmaz', async () => {
    const { prisma } = buildPrisma({ disp: DISP_RECOMMENDED });
    const approval = buildApproval({ eligible: false });
    await expect(svc(prisma, approval).approve('t1', 'd1', { userId: 'u9' })).rejects.toThrow(ForbiddenException);
    expect(approval.approve).not.toHaveBeenCalled();
  });

  it('disposition RECOMMENDED değilse → reject', async () => {
    const { prisma } = buildPrisma({ disp: DISP_HELD });
    await expect(svc(prisma).approve('t1', 'd1', { userId: 'u2' })).rejects.toThrow(/DISTRIBUTION_RECOMMENDED onaylanabilir/);
  });

  it('P4 self-approval (requester===approver) → P4.approve hatası yukarı taşınır', async () => {
    const { prisma } = buildPrisma({ disp: DISP_RECOMMENDED });
    const approval = buildApproval({ eligible: true });
    approval.approve = jest.fn().mockRejectedValue(new BadRequestException('SELF_APPROVAL_FORBIDDEN'));
    await expect(svc(prisma, approval).approve('t1', 'd1', { userId: 'u1' })).rejects.toThrow(/SELF_APPROVAL_FORBIDDEN/);
  });
});

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ post â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
describe('DispositionPostingService.post', () => {
  it.each(['USD', '', undefined])('H07: advance offset rejects mismatched/unknown account currency %s after authoritative gates, without writes', async currency => {
    const { prisma, tx } = buildPrisma({ disp: DISP_APPROVED, lines: [{ id: 'h07-offset', type: 'OFFSET_CLIENT_ADVANCE', amount: D(100), caseClientId: 'cc-A' }] });
    tx.caseBalance.findFirst.mockResolvedValue({ id: 'cb-1', currency } as any);
    const approval = buildApproval();
    await expect(svc(prisma, approval).post('t1', 'd1', { userId: 'u3' })).rejects.toMatchObject({ status: 409, response: { code: 'ADVANCE_CURRENCY_MISMATCH' } });
    expect(approval.assertApproverExecutionAuthorityInTx).toHaveBeenCalledWith(tx, 'u3', 't1');
    expect(tx.$queryRaw).toHaveBeenCalled();
    expect(tx.caseBalance.findFirst).toHaveBeenCalledWith({ where: { caseId: 'case1', tenantId: 't1' }, select: { id: true, currency: true } });
    expect(tx.caseBalance.create).not.toHaveBeenCalled();
    expect(tx.balanceLedger.create).not.toHaveBeenCalled();
    expect(tx.accountingJournalEntry.create).not.toHaveBeenCalled();
    expect(tx.collectionDisposition.updateMany).not.toHaveBeenCalled();
    expect(approval.markExecutionSucceeded).not.toHaveBeenCalled();
  });
  it('happy: DISTRIBUTION_APPROVED + APPROVED P4 → POSTED + markExecutionSucceeded', async () => {
    const { prisma, tx } = buildPrisma({ disp: DISP_APPROVED, lines: [{ id: 'l1', type: 'CLIENT_PAYABLE', amount: D(100), caseClientId: 'cc-A' }] });
    const approval = buildApproval();
    const res = await svc(prisma, approval).post('t1', 'd1', { userId: 'u3' });
    expect(res).toEqual({ posted: true, dispositionId: 'd1', lineCount: 1 });
    expect(approval.isApproverEligible).toHaveBeenCalledWith('u3', 't1');
    expect(tx.collectionDisposition.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ status: 'DISTRIBUTION_APPROVED' }), data: expect.objectContaining({ status: 'POSTED', postedById: 'u3' }) }),
    );
    expect(tx.accountingJournalEntry.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          sourceType: 'COLLECTION_DISPOSITION_LINE',
          sourceId: 'l1',
          sourceAction: 'posted',
          lines: { create: expect.arrayContaining([expect.objectContaining({ dispositionLineId: 'l1', caseClientId: 'cc-A' })]) },
        }),
      }),
    );
    expect(approval.markExecutionSucceeded).toHaveBeenCalledWith('appr-1', 'u3');
  });

  it('capability olmayan kullanıcı DISTRIBUTION_APPROVED disposition post edemez -> 403, ledger/journal yazılmaz', async () => {
    const { prisma, tx } = buildPrisma({ disp: DISP_APPROVED, lines: [{ id: 'l1', type: 'CLIENT_PAYABLE', amount: D(100), caseClientId: 'cc-A' }] });
    const approval = buildApproval({ eligible: false });

    await expect(svc(prisma, approval).post('t1', 'd1', { userId: 'u-ordinary' })).rejects.toThrow(ForbiddenException);

    expect(approval.isApproverEligible).toHaveBeenCalledWith('u-ordinary', 't1');
    expect(prisma.officeApprovalRequest.findFirst).not.toHaveBeenCalled();
    expect(prisma.collectionDispositionLine.findMany).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(tx.balanceLedger.create).not.toHaveBeenCalled();
    expect(tx.accountingJournalEntry.create).not.toHaveBeenCalled();
    expect(approval.markExecutionSucceeded).not.toHaveBeenCalled();
  });

  it('disposition APPROVED değilse → reject (Partner/Manager onayı gerekir)', async () => {
    const { prisma } = buildPrisma({ disp: DISP_RECOMMENDED });
    await expect(svc(prisma).post('t1', 'd1', { userId: 'u3' })).rejects.toThrow(/DISTRIBUTION_APPROVED post edilebilir/);
  });

  it('P4 request APPROVED değilse → conflict (post yasak)', async () => {
    const { prisma } = buildPrisma({ disp: DISP_APPROVED, approval: { status: 'PENDING_APPROVAL' }, lines: [{ id: 'l1', type: 'CLIENT_PAYABLE', amount: D(100), caseClientId: 'cc-A' }] });
    await expect(svc(prisma).post('t1', 'd1', { userId: 'u3' })).rejects.toThrow(/APPROVED değil/);
  });

  it('manualReversalRequiredAt marker taşıyan disposition post edilmez; manual review olur ve mutation yoktur', async () => {
    const { prisma } = buildPrisma({
      disp: { ...DISP_APPROVED, manualReversalRequiredAt: new Date('2026-06-27T00:00:00.000Z') },
      lines: [{ id: 'l1', type: 'CLIENT_PAYABLE', amount: D(100), caseClientId: 'cc-A' }],
    });
    const approval = buildApproval();
    await expect(svc(prisma, approval).post('t1', 'd1', { userId: 'u3' })).rejects.toThrow(/manuel reversal|inceleme/);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(approval.markExecutionSucceeded).not.toHaveBeenCalled();
  });
  it('OFFSET_CLIENT_ADVANCE → BalanceLedger CREDIT korelasyonlu (mevcut line id ile)', async () => {
    const { prisma, tx } = buildPrisma({ disp: DISP_APPROVED, lines: [{ id: 'lineX', type: 'OFFSET_CLIENT_ADVANCE', amount: D(100) }] });
    await svc(prisma).post('t1', 'd1', { userId: 'u3' });
    expect(tx.balanceLedger.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ type: 'CREDIT', amount: D(100), source: 'disposition_line:lineX', sourceId: 'lineX' }) }),
    );
  });

  it('line toplamı != totalAmount (tamper guard) → reject', async () => {
    const { prisma } = buildPrisma({ disp: DISP_APPROVED, lines: [{ id: 'l1', type: 'CLIENT_PAYABLE', amount: D(70) }] });
    await expect(svc(prisma).post('t1', 'd1', { userId: 'u3' })).rejects.toThrow(/eşit olmalı/);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('collection CONFIRMED değilse (approve→post arası iptal) → reject', async () => {
    const { prisma } = buildPrisma({ disp: DISP_APPROVED, col: { status: 'CANCELLED' }, lines: [{ id: 'l1', type: 'CLIENT_PAYABLE', amount: D(100), caseClientId: 'cc-A' }] });
    await expect(svc(prisma).post('t1', 'd1', { userId: 'u3' })).rejects.toThrow(/posting yasak/);
  });
});

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ FAZ-1b reimbursement application â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
describe('DispositionPostingService FAZ-1b reimbursement', () => {
  it('recommend: REIMBURSEMENT satırı expenseRequestId taşımıyorsa → reject', async () => {
    const { prisma } = buildPrisma();
    await expect(
      svc(prisma).recommend('t1', 'd1', { lines: [{ type: 'CLIENT_EXPENSE_REIMBURSEMENT', amount: '100' }] }, { userId: 'u1' }),
    ).rejects.toThrow(/expenseRequestId zorunlu/);
  });

  it('recommend: REIMBURSEMENT satırı expenseRequestId line\'a yazılır', async () => {
    const { prisma, tx } = buildPrisma();
    await svc(prisma).recommend('t1', 'd1', { lines: [{ type: 'CLIENT_EXPENSE_REIMBURSEMENT', amount: '100', expenseRequestId: 'er1' }] }, { userId: 'u1' });
    expect(tx.collectionDispositionLine.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ type: 'CLIENT_EXPENSE_REIMBURSEMENT', expenseRequestId: 'er1' }) }),
    );
  });

  it('post: REIMBURSEMENT → APPLY application yazılır (CLIENT_FRONTED; paidTotal mutate YOK)', async () => {
    const { prisma, tx } = buildPrisma({ disp: DISP_APPROVED, lines: [{ id: 'l1', type: 'CLIENT_EXPENSE_REIMBURSEMENT', amount: D(100), caseClientId: 'cc-A', expenseRequestId: 'er1' }] });
    await svc(prisma).post('t1', 'd1', { userId: 'u3' });
    expect(tx.collectionDispositionExpenseApplication.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ expenseRequestId: 'er1', kind: 'APPLY', amount: D(100), reimbursementScope: 'CLIENT_FRONTED', collectionDispositionLineId: 'l1' }) }),
    );
    expect(tx.accountingJournalEntry.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          sourceType: 'COLLECTION_DISPOSITION_EXPENSE_APPLICATION',
          sourceId: 'app-1',
          sourceAction: 'apply',
          entryType: 'COLLECTION_DISPOSITION_EXPENSE_APPLICATION_APPLIED',
          lines: { create: expect.arrayContaining([
            expect.objectContaining({ accountCode: 'CLIENT_EXPENSE_RECEIVABLE', direction: 'CREDIT', expenseApplicationId: 'app-1', dispositionLineId: 'l1' }),
          ]) },
        }),
      }),
    );    expect((tx.expenseRequest as any).update).toBeUndefined(); // projection-first: paidTotal mutate YOK (update yok)
  });

  it('post: reimbursement journal write hatasi transaction post update oncesi fail-closed kalir', async () => {
    const { prisma, tx } = buildPrisma({ disp: DISP_APPROVED, lines: [{ id: 'l1', type: 'CLIENT_EXPENSE_REIMBURSEMENT', amount: D(100), caseClientId: 'cc-A', expenseRequestId: 'er1' }] });
    const writer = { write: jest.fn().mockResolvedValue({ ok: false, errors: [{ code: 'WRITER_DOWN' }] }) };
    await expect(svc(prisma, undefined, undefined, writer).post('t1', 'd1', { userId: 'u3' })).rejects.toThrow(/Expense application journal write failed/);
    expect(tx.collectionDispositionExpenseApplication.create).toHaveBeenCalled();
    expect(tx.collectionDisposition.updateMany).not.toHaveBeenCalled();
  });
  it('post: FIRM_EXPENSE_REIMBURSEMENT → reimbursementScope FIRM_FRONTED', async () => {
    const { prisma, tx } = buildPrisma({ disp: DISP_APPROVED, lines: [{ id: 'l1', type: 'FIRM_EXPENSE_REIMBURSEMENT', amount: D(100), expenseRequestId: 'er1' }] });
    await svc(prisma).post('t1', 'd1', { userId: 'u3' });
    expect(tx.collectionDispositionExpenseApplication.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ reimbursementScope: 'FIRM_FRONTED' }) }),
    );
  });

  it('post: hedef masraf APPROVED değilse → reject (application yazılmaz)', async () => {
    const { prisma, tx } = buildPrisma({
      disp: DISP_APPROVED,
      lines: [{ id: 'l1', type: 'CLIENT_EXPENSE_REIMBURSEMENT', amount: D(100), caseClientId: 'cc-A', expenseRequestId: 'er1' }],
      expenseRequest: { totalAmount: D(50), paidTotal: D(0), currency: 'TRY', status: 'SENT', expenseApprovalStatus: 'PENDING_APPROVAL' },
    });
    await expect(svc(prisma).post('t1', 'd1', { userId: 'u3' })).rejects.toThrow(/APPROVED/);
    expect(tx.collectionDispositionExpenseApplication.create).not.toHaveBeenCalled();
  });

  it('post: reimbursement tutarı masraf kalanını aşarsa → reject', async () => {
    const { prisma } = buildPrisma({ disp: DISP_APPROVED, lines: [{ id: 'l1', type: 'CLIENT_EXPENSE_REIMBURSEMENT', amount: D(100), caseClientId: 'cc-A', expenseRequestId: 'er1' }] });
    await expect(svc(prisma, undefined, buildReadService(D(40))).post('t1', 'd1', { userId: 'u3' })).rejects.toThrow(/aşamaz|kalanını/);
  });

  // ROLL-001 — reimbursement APPLY yolu ClientOffsetService ile AYNI advisory-lock key'ini üretmeli.
  it('post: REIMBURSEMENT → pg_advisory_xact_lock çağrılır, key ClientOffsetService.lockKey ile BİREBİR aynı format', async () => {
    const { prisma, tx } = buildPrisma({ disp: DISP_APPROVED, lines: [{ id: 'l1', type: 'CLIENT_EXPENSE_REIMBURSEMENT', amount: D(100), caseClientId: 'cc-A', expenseRequestId: 'er1' }] });
    await svc(prisma).post('t1', 'd1', { userId: 'u3' });
    // clientOffsetLockKey('t1', 'client-A', 'TRY') = 'client-offset:t1:client-A:TRY'. Mali izin kilidi ondan önce alınır.
    expect(lockKeys(tx)).toEqual(['finance-authority:t1', 'client-offset:t1:client-A:TRY']);
  });

  it('post: advisory-lock, authoritative expense okuması + computeExpenseRemaining hesabından ÖNCE alınır', async () => {
    const { prisma, tx } = buildPrisma({ disp: DISP_APPROVED, lines: [{ id: 'l1', type: 'CLIENT_EXPENSE_REIMBURSEMENT', amount: D(100), caseClientId: 'cc-A', expenseRequestId: 'er1' }] });
    await svc(prisma).post('t1', 'd1', { userId: 'u3' });
    const lockOrder = (tx.$executeRaw as jest.Mock).mock.invocationCallOrder[1]; // [0] mali izin kilidi
    const applyOrder = (tx.collectionDispositionExpenseApplication.create as jest.Mock).mock.invocationCallOrder[0];
    expect(lockOrder).toBeLessThan(applyOrder);
  });

  it('post: OFFSET_CLIENT_ADVANCE satırında advisory-lock ALINMAZ (yalnız reimbursement path kilitli)', async () => {
    const { prisma, tx } = buildPrisma({ disp: DISP_APPROVED, lines: [{ id: 'l1', type: 'OFFSET_CLIENT_ADVANCE', amount: D(100) }] });
    await svc(prisma).post('t1', 'd1', { userId: 'u3' });
    expect(lockKeys(tx)).toEqual(['finance-authority:t1']);
  });
});

describe('B4 + B10 — dağıtım post yetkisi transaction içinde, ilk mali yazmadan ÖNCE', () => {
  it('yetkili kontrol tx içinde ilk yazmadan önce çağrılır', async () => {
    const { prisma, tx } = buildPrisma({ disp: DISP_APPROVED, lines: [{ id: 'l1', type: 'CLIENT_PAYABLE', amount: D(100), caseClientId: 'cc-A' }] });
    const approval = buildApproval();
    await svc(prisma, approval).post('t1', 'd1', { userId: 'u3' });
    expect(approval.assertApproverExecutionAuthorityInTx).toHaveBeenCalledWith(tx, 'u3', 't1');
    const authAt = approval.assertApproverExecutionAuthorityInTx.mock.invocationCallOrder[0];
    expect(authAt).toBeLessThan((tx.collectionDisposition.updateMany as jest.Mock).mock.invocationCallOrder[0]);
    expect(authAt).toBeLessThan((tx.accountingJournalEntry.create as jest.Mock).mock.invocationCallOrder[0]);
  });

  it('tx içindeki yetkili kontrol reddederse (ör. arada iptal / VIEWER) ledger, journal ve POSTED yazılmaz', async () => {
    const { prisma, tx } = buildPrisma({ disp: DISP_APPROVED, lines: [{ id: 'l1', type: 'CLIENT_PAYABLE', amount: D(100), caseClientId: 'cc-A' }] });
    const approval = buildApproval();
    approval.assertApproverExecutionAuthorityInTx.mockRejectedValueOnce(new ForbiddenException('iptal edildi'));
    await expect(svc(prisma, approval).post('t1', 'd1', { userId: 'u3' })).rejects.toThrow(ForbiddenException);
    expect(tx.balanceLedger.create).not.toHaveBeenCalled();
    expect(tx.accountingJournalEntry.create).not.toHaveBeenCalled();
    expect(tx.collectionDisposition.updateMany).not.toHaveBeenCalled();
    expect(approval.markExecutionSucceeded).not.toHaveBeenCalled();
  });
});

// F06 R03 PR-4 — iade satırına bağlanan masraf talebi: öneri anında (onay isteğinden ÖNCE) ve post() içinde doğrulama
describe('F06 R03 PR-4 — iade satırı ↔ onaylı masraf talebi', () => {
  const ER = (over: Record<string, unknown> = {}) => ({ ...DEFAULT_EXPENSE_REQUEST, totalAmount: D(100), ...over });
  const CLUSTER = { ...DISP_HELD, beneficiaryScope: 'CASE_CREDITOR_CLUSTER', caseClientId: null };
  const TWO_CREDITORS = [{ id: 'cc-A', clientId: 'client-A' }, { id: 'cc-B', clientId: 'client-B' }];
  const clientLine = (over: Record<string, unknown> = {}) => ({ type: 'CLIENT_EXPENSE_REIMBURSEMENT', amount: '100', expenseRequestId: 'er1', ...over });
  const firmLine = (over: Record<string, unknown> = {}) => ({ type: 'FIRM_EXPENSE_REIMBURSEMENT', amount: '100', expenseRequestId: 'er1', ...over });
  const coded = (code: string) => ({ status: 400, response: { statusCode: 400, error: 'Bad Request', code, message: expect.any(String) } });

  describe('recommend', () => {
    const expectRejected = async (code: string, prismaOpts: any, lines: any[], remaining?: Prisma.Decimal) => {
      const { prisma, tx } = buildPrisma(prismaOpts);
      const approval = buildApproval();
      await expect(svc(prisma, approval, buildReadService(remaining)).recommend('t1', 'd1', { lines } as any, { userId: 'u1' })).rejects.toMatchObject(coded(code));
      // reddedilen öneri onay kuyruğuna düşmez; satır / durum yazılmaz
      expect(approval.createPendingRequestInTransaction).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(tx.collectionDispositionLine.create).not.toHaveBeenCalled();
      return prisma;
    };

    it('talep bu büroda / bu dosyada yok → EXPENSE_REIMBURSEMENT_NOT_FOUND (okuma büro + dosya ile sınırlı)', async () => {
      const prisma = await expectRejected('EXPENSE_REIMBURSEMENT_NOT_FOUND', { expenseRequests: { er1: null } }, [clientLine()]);
      expect(prisma.expenseRequest.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: ['er1'] }, tenantId: 't1', caseId: 'case1', AND: [{ clientId: { in: ['client-A'] } }] } }));
    });

    it('masraf görünüm bayrağı açık ama izin çözücüsü yok → 403 ile kapanır; talep okunmaz, onay talebi açılmaz', async () => {
      const previous = process.env.OFFICE_EXPENSE_VIEW_SCOPE_ENABLED;
      process.env.OFFICE_EXPENSE_VIEW_SCOPE_ENABLED = 'true';
      try {
        const { prisma } = buildPrisma();
        const approval = buildApproval();
        await expect(svc(prisma, approval).recommend('t1', 'd1', { lines: [clientLine()] } as any, { userId: 'u1' })).rejects.toMatchObject({
          status: 403, response: { code: 'EXPENSE_VIEW_SCOPE_UNRESOLVED' },
        });
        expect(prisma.expenseRequest.findMany).not.toHaveBeenCalled();
        expect(approval.createPendingRequestInTransaction).not.toHaveBeenCalled();
      } finally {
        if (previous === undefined) delete process.env.OFFICE_EXPENSE_VIEW_SCOPE_ENABLED;
        else process.env.OFFICE_EXPENSE_VIEW_SCOPE_ENABLED = previous;
      }
    });

    it('iptal edilmiş talep → EXPENSE_REIMBURSEMENT_CANCELLED', async () => {
      await expectRejected('EXPENSE_REIMBURSEMENT_CANCELLED', { expenseRequest: ER({ status: 'CANCELLED' }) }, [clientLine()]);
    });

    it.each(['PENDING_APPROVAL', 'REJECTED'])('onaylı olmayan talep (%s) → EXPENSE_REIMBURSEMENT_NOT_APPROVED', async (expenseApprovalStatus) => {
      await expectRejected('EXPENSE_REIMBURSEMENT_NOT_APPROVED', { expenseRequest: ER({ expenseApprovalStatus }) }, [clientLine()]);
    });

    it('para birimi dağıtımınkinden farklı → EXPENSE_REIMBURSEMENT_CURRENCY_MISMATCH', async () => {
      await expectRejected('EXPENSE_REIMBURSEMENT_CURRENCY_MISMATCH', { expenseRequest: ER({ currency: 'USD' }) }, [clientLine()]);
    });

    it('para birimi boş talep TRY sayılır (post() ile aynı kural)', async () => {
      const { prisma } = buildPrisma({ expenseRequest: ER({ currency: null }) });
      await expect(svc(prisma).recommend('t1', 'd1', { lines: [clientLine()] } as any, { userId: 'u1' })).resolves.toMatchObject({ recommended: true });
    });

    it.each([
      ['müvekkil masraf iadesi', clientLine()],
      ['firma masraf mahsubu (SINGLE: etkin alacaklı = dağıtımın alacaklısı)', firmLine()],
    ])('talebin müvekkili etkin alacaklının müvekkili değil — %s → EXPENSE_REIMBURSEMENT_CLIENT_MISMATCH', async (_n, line) => {
      await expectRejected('EXPENSE_REIMBURSEMENT_CLIENT_MISMATCH', { expenseRequest: ER({ clientId: 'client-B' }) }, [line]);
    });

    it('CLUSTER: satırın alacaklısı başka müvekkil → EXPENSE_REIMBURSEMENT_CLIENT_MISMATCH (iki tür için de)', async () => {
      for (const line of [clientLine({ caseClientId: 'cc-B' }), firmLine({ caseClientId: 'cc-B' })]) {
        await expectRejected('EXPENSE_REIMBURSEMENT_CLIENT_MISMATCH', { disp: CLUSTER, validCaseClients: TWO_CREDITORS }, [line]);
      }
    });

    it('etkin alacaklının dosya kaydı çözülemiyorsa eşleşme kanıtlanamaz → EXPENSE_REIMBURSEMENT_CLIENT_MISMATCH (fail-closed)', async () => {
      await expectRejected('EXPENSE_REIMBURSEMENT_CLIENT_MISMATCH', { validCaseClients: [] }, [firmLine()]);
    });

    it('tutar kalanı aşıyor → EXPENSE_REIMBURSEMENT_EXCEEDS_REMAINING; kalan 0 ise her tutar aşar', async () => {
      await expectRejected('EXPENSE_REIMBURSEMENT_EXCEEDS_REMAINING', {}, [clientLine()], D(99.99));
      await expectRejected('EXPENSE_REIMBURSEMENT_EXCEEDS_REMAINING', {}, [clientLine({ amount: '0.01' }), { type: 'CLIENT_PAYABLE', amount: '99.99' }], D(0));
    });

    it('aynı talebe iki satır: TOPLAMLARI kalanı aşıyorsa ret; kalana eşitse kabul (kalan talep başına, kilitten önce ve kilit altında birer kez hesaplanır)', async () => {
      const lines = [clientLine({ amount: '60' }), firmLine({ amount: '40' })];
      await expectRejected('EXPENSE_REIMBURSEMENT_EXCEEDS_REMAINING', {}, lines, D(99));
      const { prisma, tx } = buildPrisma();
      const read = buildReadService(D(100));
      await expect(svc(prisma, undefined, read).recommend('t1', 'd1', { lines } as any, { userId: 'u1' })).resolves.toMatchObject({ recommended: true, lineCount: 2 });
      expect(read.computeExpenseRemaining.mock.calls).toEqual([[prisma, 't1', 'er1', D(50), D(0)], [tx, 't1', 'er1', D(50), D(0)]]);
    });

    it('açık (post edilmemiş) başka dağıtımların ayırdığı tutar kalandan düşer; sorgu büro + açık durum + kendi dağıtımı hariç', async () => {
      const reservations = [{ expenseRequestId: 'er1', _sum: { amount: D(40) } }];
      const lines = [clientLine({ amount: '60.01' }), { type: 'CLIENT_PAYABLE', amount: '39.99' }];
      const rejected = buildPrisma({ reservations });
      await expect(svc(rejected.prisma, undefined, buildReadService(D(100))).recommend('t1', 'd1', { lines } as any, { userId: 'u1' }))
        .rejects.toMatchObject({ response: { code: 'EXPENSE_REIMBURSEMENT_EXCEEDS_REMAINING' } });
      const accepted = buildPrisma({ reservations });
      await expect(svc(accepted.prisma, undefined, buildReadService(D(100))).recommend('t1', 'd1', { lines: [clientLine({ amount: '60' }), { type: 'CLIENT_PAYABLE', amount: '40' }] } as any, { userId: 'u1' }))
        .resolves.toMatchObject({ recommended: true });
      expect(accepted.prisma.collectionDispositionLine.groupBy).toHaveBeenCalledWith(expect.objectContaining({
        where: { expenseRequestId: { in: ['er1'] }, disposition: { tenantId: 't1', status: { in: ['DISTRIBUTION_RECOMMENDED', 'DISTRIBUTION_APPROVED'] }, id: { not: 'd1' } } },
      }));
    });

    it('tek alacaklı kapsamı: satıra yazılan BAŞKA alacaklı eşleşmeyi kaydıramaz (etkin alacaklı dağıtımınkidir)', async () => {
      const { prisma } = buildPrisma({ validCaseClients: TWO_CREDITORS, expenseRequest: ER({ clientId: 'client-B' }) });
      await expect(svc(prisma, undefined, buildReadService(D(100))).recommend('t1', 'd1', { lines: [firmLine({ amount: '100', caseClientId: 'cc-B' })] } as any, { userId: 'u1' }))
        .rejects.toMatchObject({ response: { code: 'EXPENSE_REIMBURSEMENT_CLIENT_MISMATCH' } });
    });

    it('eşleşen mutlu yol: doğrulama onay isteğinden ÖNCE koşar; satır talep kimliğiyle yazılır', async () => {
      const { prisma, tx } = buildPrisma({ disp: CLUSTER, validCaseClients: TWO_CREDITORS, expenseRequests: { erA: ER(), erB: ER({ clientId: 'client-B', totalAmount: D(30) }) } });
      const approval = buildApproval();
      const read = buildReadService(D(70));
      const res = await svc(prisma, approval, read).recommend('t1', 'd1', {
        lines: [clientLine({ amount: '70', caseClientId: 'cc-A', expenseRequestId: 'erA' }), firmLine({ amount: '30', caseClientId: 'cc-B', expenseRequestId: 'erB' })],
      } as any, { userId: 'u1' });
      expect(res).toMatchObject({ recommended: true, lineCount: 2 });
      expect(read.computeExpenseRemaining.mock.invocationCallOrder[0]).toBeLessThan(approval.createPendingRequestInTransaction.mock.invocationCallOrder[0]);
      expect(tx.collectionDispositionLine.create.mock.calls.map(([a]: any[]) => [a.data.type, a.data.caseClientId, a.data.expenseRequestId])).toEqual([
        ['CLIENT_EXPENSE_REIMBURSEMENT', 'cc-A', 'erA'],
        ['FIRM_EXPENSE_REIMBURSEMENT', 'cc-B', 'erB'],
      ]);
    });

    it.each(['client-A', 'client-Z'])('D05-1 — CLUSTER + alacaklısı verilmemiş firma satırı kodlu 400 alır (masrafın müvekkili %s); onay isteği ve satır oluşmaz', async (clientId) => {
      const lines = [firmLine({ amount: '40' }), { type: 'CLIENT_PAYABLE', amount: '60', caseClientId: 'cc-A' }];
      await expectRejected('EXPENSE_REIMBURSEMENT_CREDITOR_REQUIRED', { disp: CLUSTER, validCaseClients: TWO_CREDITORS, expenseRequest: ER({ clientId }) }, lines);
    });

    it('D05-1 — tek alacaklı kapsamında alacaklısız firma satırı bugünkü gibi önerilir (satır alacaklısız yazılır)', async () => {
      const { prisma, tx } = buildPrisma({ expenseRequest: ER() });
      await expect(svc(prisma).recommend('t1', 'd1', { lines: [firmLine()] } as any, { userId: 'u1' })).resolves.toMatchObject({ recommended: true });
      expect(tx.collectionDispositionLine.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ type: 'FIRM_EXPENSE_REIMBURSEMENT', caseClientId: null, expenseRequestId: 'er1' }) }));
    });

    it('iade satırı yoksa masraf okuması yapılmaz', async () => {
      const { prisma } = buildPrisma();
      const read = buildReadService();
      await svc(prisma, undefined, read).recommend('t1', 'd1', { lines: [{ type: 'CLIENT_PAYABLE', amount: '100' }] }, { userId: 'u1' });
      expect(prisma.expenseRequest.findMany).not.toHaveBeenCalled();
      expect(read.computeExpenseRemaining).not.toHaveBeenCalled();
    });
  });

  describe('post', () => {
    const LINE = { id: 'l1', type: 'CLIENT_EXPENSE_REIMBURSEMENT', amount: D(100), caseClientId: 'cc-A', expenseRequestId: 'er1' };
    const FIRM = { id: 'l1', type: 'FIRM_EXPENSE_REIMBURSEMENT', amount: D(100), caseClientId: null, expenseRequestId: 'er1' };
    const expectRejected = async (code: string, prismaOpts: any, remaining?: Prisma.Decimal) => {
      const { prisma, tx } = buildPrisma({ disp: DISP_APPROVED, lines: [LINE], ...prismaOpts });
      const approval = buildApproval();
      await expect(svc(prisma, approval, buildReadService(remaining)).post('t1', 'd1', { userId: 'u3' })).rejects.toMatchObject(coded(code));
      expect(tx.collectionDispositionExpenseApplication.create).not.toHaveBeenCalled();
      expect(tx.accountingJournalEntry.create).not.toHaveBeenCalled();
      expect(tx.collectionDisposition.updateMany).not.toHaveBeenCalled();
      expect(approval.markExecutionSucceeded).not.toHaveBeenCalled();
      return tx;
    };

    it('talep bu büroda / bu dosyada yok → EXPENSE_REIMBURSEMENT_NOT_FOUND (kilit alınmadan)', async () => {
      const tx = await expectRejected('EXPENSE_REIMBURSEMENT_NOT_FOUND', { expenseRequest: null, expenseRequests: { er1: null } });
      expect(tx.expenseRequest.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'er1', tenantId: 't1', caseId: 'case1' } }));
      expect(lockKeys(tx)).toEqual(['finance-authority:t1']);
    });

    it('iptal edilmiş talep → EXPENSE_REIMBURSEMENT_CANCELLED', async () => {
      await expectRejected('EXPENSE_REIMBURSEMENT_CANCELLED', { expenseRequest: ER({ status: 'CANCELLED' }) });
    });

    it.each(['PENDING_APPROVAL', 'REJECTED'])('onaylı olmayan talep (%s) → EXPENSE_REIMBURSEMENT_NOT_APPROVED', async (expenseApprovalStatus) => {
      await expectRejected('EXPENSE_REIMBURSEMENT_NOT_APPROVED', { expenseRequest: ER({ expenseApprovalStatus }) });
    });

    it('para birimi farklı → EXPENSE_REIMBURSEMENT_CURRENCY_MISMATCH', async () => {
      await expectRejected('EXPENSE_REIMBURSEMENT_CURRENCY_MISMATCH', { expenseRequest: ER({ currency: 'USD' }) });
    });

    it('tutar kalanı aşıyor → EXPENSE_REIMBURSEMENT_EXCEEDS_REMAINING', async () => {
      await expectRejected('EXPENSE_REIMBURSEMENT_EXCEEDS_REMAINING', {}, D(99.99));
    });

    it('talebin müvekkili satırın alacaklısının müvekkili değil → EXPENSE_REIMBURSEMENT_CLIENT_MISMATCH (kilit altında, kalan hesabından önce)', async () => {
      const read = buildReadService();
      const { prisma, tx } = buildPrisma({ disp: DISP_APPROVED, lines: [LINE], expenseRequest: ER({ clientId: 'client-B' }) });
      await expect(svc(prisma, undefined, read).post('t1', 'd1', { userId: 'u3' })).rejects.toMatchObject(coded('EXPENSE_REIMBURSEMENT_CLIENT_MISMATCH'));
      expect(tx.caseClient.findFirst).toHaveBeenCalledWith({ where: { id: 'cc-A', caseId: 'case1', client: { tenantId: 't1' } }, select: { clientId: true } });
      expect(lockKeys(tx)).toEqual(['finance-authority:t1', 'client-offset:t1:client-B:TRY']);
      expect(read.computeExpenseRemaining).not.toHaveBeenCalled();
      expect(tx.collectionDispositionExpenseApplication.create).not.toHaveBeenCalled();
      expect(tx.collectionDisposition.updateMany).not.toHaveBeenCalled();
    });

    it('firma satırı (SINGLE, satırda alacaklı yok): etkin alacaklı dağıtımın alacaklısıdır → uyuşmazsa CLIENT_MISMATCH, uyuşursa APPLY', async () => {
      await expectRejected('EXPENSE_REIMBURSEMENT_CLIENT_MISMATCH', { lines: [FIRM], expenseRequest: ER({ clientId: 'client-B' }) });
      const { prisma, tx } = buildPrisma({ disp: DISP_APPROVED, lines: [FIRM] });
      await svc(prisma).post('t1', 'd1', { userId: 'u3' });
      expect(tx.caseClient.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: 'cc-A' }) }));
      expect(tx.collectionDispositionExpenseApplication.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ reimbursementScope: 'FIRM_FRONTED' }) }));
    });

    it('etkin alacaklının dosya kaydı yoksa → CLIENT_MISMATCH (fail-closed)', async () => {
      await expectRejected('EXPENSE_REIMBURSEMENT_CLIENT_MISMATCH', { lines: [FIRM], validCaseClients: [] });
    });

    it.each(['client-A', 'client-Z'])('D05-1 — CLUSTER + alacaklısı verilmemiş firma satırı (karardan önce onaylanmış) kodlu 400 alır (masrafın müvekkili %s); APPLY / fiş / POSTED yok', async (clientId) => {
      await expectRejected('EXPENSE_REIMBURSEMENT_CREDITOR_REQUIRED', {
        disp: { ...DISP_APPROVED, beneficiaryScope: 'CASE_CREDITOR_CLUSTER', caseClientId: null },
        lines: [FIRM], validCaseClients: TWO_CREDITORS, expenseRequest: ER({ clientId }),
      });
    });

    it('eşleşen mutlu yol: eşleşme kilitten SONRA, APPLY yazımından ÖNCE doğrulanır', async () => {
      const { prisma, tx } = buildPrisma({ disp: DISP_APPROVED, lines: [LINE] });
      await expect(svc(prisma).post('t1', 'd1', { userId: 'u3' })).resolves.toEqual({ posted: true, dispositionId: 'd1', lineCount: 1 });
      const order = (mock: unknown) => (mock as jest.Mock).mock.invocationCallOrder[0];
      const offsetLock = (tx.$executeRaw as jest.Mock).mock.invocationCallOrder[1]; // [0] mali yetki kilidi (soru 51-B)
      expect(offsetLock).toBeLessThan(order(tx.caseClient.findFirst));
      expect(order(tx.caseClient.findFirst)).toBeLessThan(order(tx.collectionDispositionExpenseApplication.create));
    });
  });
});

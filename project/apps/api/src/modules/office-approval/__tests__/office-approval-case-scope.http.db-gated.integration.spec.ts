// Modül grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('pdf-poppler is stubbed in unit tests'); } }));

import { INestApplication } from '@nestjs/common';
import { LawyerRank, Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { linkClient } from '../../../../test/client-currency-fixture';
import { buildScopeApp, scopeFlag, scopeHttp } from '../../../../test/p3-scope-world';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { CASE_VIEW_ALL_KEY } from '../../case/case-view-scope';
import { CaseViewScopeModule } from '../../case/case-view-scope.module';
import { CaseViewScopeService } from '../../case/case-view-scope.service';
import { stableJsonHash } from '../../permission-diagnostics/guided-edge/canonical-json';
import { OfficeApprovalExecutorModule } from '../office-approval-executor.module';
import { OfficeApprovalModule } from '../office-approval.module';
import { syntheticTckn } from './synthetic-tckn.fixture';
import { appointFinanceManager, appointSecondFinanceApprover, grantClientFinance } from '../../../../test/finance-access';

/**
 * FINAL R03 / Y-8 — genel onay motorunda dosya kapsamı. Gerçek HTTP + gerçek PostgreSQL; bütün veriler sentetiktir.
 *
 * Her onay türü × {dosyaya bağlı onaycı, ilişkisiz ortak, büro geneli izinli ortak, talep sahibi, başka büro}. Dosyayı göremeyen
 * kişi kutuda, ayrıntıda ve altı işlem ucunda VAR OLMAYAN taleple aynı 404 gövdesini alır; talep, denetim ve alan satırı değişmez.
 * Talep sahibinin bu testte dosyayla hiçbir bağı yoktur: kendi talebini yine görür ve geri çeker, ama karara bağlayamaz.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error('Y-8 onay dosya kapsamı testi CI ortamında TEST_DATABASE_URL ister.');
const describeDb = TEST_DB_URL ? describe : describe.skip;

type Person = 'talep' | 'devralan' | 'bagli' | 'ilgisiz' | 'tumu' | 'adminOrtak' | 'adminBagli' | 'baskaBuro';
type Seeded = { targetType: string; targetRef: string; savedIntent: Prisma.InputJsonObject };

describeDb('Y-8 — onay kutusu, karar ve yürütme talebin dosyasını görmeyi ister', () => {
  jest.setTimeout(240_000);
  let db: PrismaClient;
  let app: INestApplication;
  const http = scopeHttp(() => app);
  const flag = scopeFlag();
  const execution = scopeFlag('OFFICE_APPROVAL_CONTROLLED_EXECUTION_ENABLED');
  const suffix = randomUUID().slice(0, 8);
  const tenantId = `test-y8-${suffix}`;
  const otherTenantId = `test-y8-b-${suffix}`;
  const missing = `yok-${suffix}`;
  const id = {} as Record<Person, string>;
  const card = {} as Record<Person, string>;
  let caseId: string;
  let otherCaseId: string;
  let clientId: string;
  let caseClientId: string;

  const person = async (key: Person, rank: LawyerRank, role: 'USER' | 'ADMIN' = 'USER') => {
    const t = key === 'baskaBuro' ? otherTenantId : tenantId;
    const office = await db.office.findUniqueOrThrow({ where: { tenantId: t } });
    id[key] = (await db.user.create({ data: { tenantId: t, email: `y8-${key.toLowerCase()}-${suffix}@example.test`, name: key, surname: 'Test', role } })).id;
    card[key] = (await db.lawyer.create({
      data: { tenantId: t, officeId: office.id, userId: id[key], name: key, surname: 'Test', lawyerRank: rank, tckn: syntheticTckn(Object.keys(id).length) },
    })).id;
  };
  const newCase = async () => (await db.case.create({ data: { tenantId, fileNumber: `Y8-${randomUUID().slice(0, 8)}`, type: 'GENERAL_EXECUTION' } })).id;

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [OfficeApprovalModule, OfficeApprovalExecutorModule, CaseViewScopeModule]);
    for (const t of [tenantId, otherTenantId]) {
      await db.tenant.create({ data: { id: t, name: t, slug: t } });
      await db.office.create({ data: { tenantId: t, name: 'Sentetik büro' } });
    }
    await person('talep', 'LAWYER');
    await person('bagli', 'PARTNER');
    await person('ilgisiz', 'PARTNER');
    await person('tumu', 'PARTNER');
    await person('adminOrtak', 'PARTNER', 'ADMIN'); // rol ve rütbe var, dosya bağı ve izin yok
    await person('adminBagli', 'LAWYER', 'ADMIN'); // onaycı değil; yalnız kontrollü yürütmeyi yapar
    await person('baskaBuro', 'PARTNER');
    await person('devralan', 'LAWYER'); // onaycı değil; yalnız süreli devir testinde yetki alır
    await db.permissionGrant.create({ data: { tenantId, subjectUserId: id.tumu, permissionKey: CASE_VIEW_ALL_KEY, effect: 'ALLOW', scope: 'GLOBAL' } });
    await db.permissionGrant.create({ data: { tenantId: otherTenantId, subjectUserId: id.baskaBuro, permissionKey: CASE_VIEW_ALL_KEY, effect: 'ALLOW', scope: 'GLOBAL' } });
    clientId = (await db.client.create({ data: { tenantId, type: 'COMPANY', companyName: 'Y8 müvekkil', displayName: 'Y8 müvekkil' } })).id;
    caseId = await newCase();
    for (const key of ['bagli', 'adminBagli'] as const) await db.caseLawyer.create({ data: { caseId, lawyerId: card[key] } });
    caseClientId = await linkClient(db, caseId, clientId, id.adminBagli);
    // Soru 17-B: bürodaki herkes bu müvekkilde mali izinlidir; 404'ün nedeni yalnız dosya kapsamıdır. Soru 51-B: mali onaycılar `bagli` ve `tumu`.
    for (const key of ['talep', 'devralan', 'bagli', 'ilgisiz', 'tumu', 'adminOrtak', 'adminBagli'] as const) await grantClientFinance(db, tenantId, id[key], clientId);
    await appointFinanceManager(db, tenantId, id.bagli);
    await appointSecondFinanceApprover(db, tenantId, id.tumu);
    otherCaseId = (await db.case.create({ data: { tenantId: otherTenantId, fileNumber: `Y8-B-${suffix}`, type: 'GENERAL_EXECUTION' } })).id;
    execution.on();
  });
  beforeEach(() => flag.on());

  afterAll(async () => {
    flag.restore();
    execution.restore();
    for (const t of [tenantId, otherTenantId]) {
      const where = { tenantId: t };
      for (const wipe of [
        () => db.clientFinancialDisclosureVersion.deleteMany({ where }), () => db.clientFinancialDisclosure.deleteMany({ where }),
        () => db.collectionDisposition.deleteMany({ where }),
        () => db.collection.deleteMany({ where }), () => db.claimItem.deleteMany({ where }), () => db.expenseRequest.deleteMany({ where }),
        () => db.officeApprovalRequest.deleteMany({ where }), () => db.permissionGrant.deleteMany({ where }),
        () => db.caseStatusHistory.deleteMany({ where: { case: where } } as never), () => db.caseLawyer.deleteMany({ where: { case: where } }),
        () => db.caseClient.deleteMany({ where: { case: where } }), () => db.case.deleteMany({ where }), () => db.client.deleteMany({ where }),
        () => db.auditLog.deleteMany({ where }), () => db.lawyer.deleteMany({ where }), () => db.user.deleteMany({ where }),
        () => db.office.deleteMany({ where }), () => db.tenant.deleteMany({ where: { id: t } }),
      ]) await (wipe() as Promise<unknown>).catch(() => undefined);
    }
    await app?.close();
    await db?.$disconnect();
  });

  // ───────────────────────── Tür → üreticinin yazdığı hedef ─────────────────────────
  const collection = async () => (await db.collection.create({
    data: {
      tenantId, caseId, idempotencyKey: `y8-${randomUUID()}`, amount: 1000, currency: 'TRY', type: 'TAHSILAT', channel: 'BANKA',
      sourceType: 'MANUAL', status: 'CONFIRMED', confirmedAt: new Date(), date: new Date(), createdById: id.talep,
    } as never,
  })).id;
  const disposition = async (status: string, approvalRequestId?: string) => {
    const collectionId = await collection();
    const row = await db.collectionDisposition.create({
      data: { tenantId, caseId, collectionId, caseClientId, beneficiaryScope: 'SINGLE_CASE_CLIENT', status, approvalRequestId, totalAmount: 1000, currency: 'TRY', createdById: id.talep } as never,
    });
    return { collectionId, dispositionId: row.id };
  };
  const version = async () => {
    const { collectionId, dispositionId } = await disposition('POSTED');
    const disclosure = await db.clientFinancialDisclosure.create({ data: { tenantId, caseId, caseClientId, collectionDispositionId: dispositionId } });
    const key = randomUUID();
    return (await db.clientFinancialDisclosureVersion.create({
      data: {
        tenantId, disclosureId: disclosure.id, version: 1, sourceCollectionId: collectionId, sourceCollectionAmount: 1000, sourceCollectionDate: new Date(),
        dispositionTotalAmount: 1000, dispositionPostedAt: new Date(), totalCollected: 1000, clientNetAmount: 1000, snapshotHash: key, sourceFingerprint: key, sendIdempotencyKey: key,
      } as never,
    })).id;
  };

  /** `owned`: kararı kendi ekranında verilen tür (genel uç, dosyayı görene kendi ret kodunu verir). */
  const TYPES: Array<{ name: string; actionCode: string; owned?: true; seed: (approvalId: string) => Promise<Seeded> }> = [
    { name: 'durum değişikliği', actionCode: 'CHANGE_STATUS', seed: async () => ({ targetType: 'LegalCase', targetRef: caseId, savedIntent: { status: 'DERKENAR' } }) },
    { name: 'mali kapanış', actionCode: 'FINANCIAL_CASE_CLOSE', seed: async () => ({ targetType: 'LegalCase', targetRef: caseId, savedIntent: { y8: 'kapanış' } }) },
    { name: 'alacak kalemi (yeni)', actionCode: 'CLAIM_ITEM_HIGH_IMPACT_CHANGE', seed: async () => ({ targetType: 'CLAIM_ITEM_CASE', targetRef: caseId, savedIntent: { y8: 'yeni' } }) },
    {
      name: 'alacak kalemi (değişiklik)', actionCode: 'CLAIM_ITEM_HIGH_IMPACT_CHANGE',
      seed: async () => ({
        targetType: 'CLAIM_ITEM', savedIntent: { y8: 'değişiklik' },
        targetRef: (await db.claimItem.create({ data: { tenantId, caseId, itemType: 'PRINCIPAL', originalAmount: 100, demandedAmount: 80, amount: 80, currency: 'TRY', liableDebtorIds: [] } })).id,
      }),
    },
    { name: 'alacak oluşumu (tekli)', actionCode: 'CLAIM_ITEM_HIGH_IMPACT_CHANGE', seed: async (key) => ({ targetType: 'CLAIM_ITEM_FORMATION_INTENT', targetRef: `tekli-${key}`, savedIntent: { caseId } }) },
    { name: 'alacak oluşumu (toplu)', actionCode: 'CLAIM_ITEM_HIGH_IMPACT_CHANGE', seed: async (key) => ({ targetType: 'CLAIM_ITEM_FORMATION_BATCH', targetRef: `toplu-${key}`, savedIntent: { caseId } }) },
    { name: 'tahsilat dağıtımı', actionCode: 'COLLECTION_DISPOSITION_POST', seed: async (key) => ({ targetType: 'COLLECTION_DISPOSITION', targetRef: (await disposition('DISTRIBUTION_RECOMMENDED', key)).dispositionId, savedIntent: { y8: 'dağıtım' } }) },
    { name: 'tahsilat iptali', actionCode: 'COLLECTION_VOID', seed: async () => ({ targetType: 'COLLECTION', targetRef: await collection(), savedIntent: { y8: 'iptal' } }) },
    { name: 'müvekkile ödeme', actionCode: 'CLIENT_PAYOUT_POST', seed: async (key) => ({ targetType: 'CLIENT_PAYOUT_REQUEST', targetRef: key, savedIntent: { caseId, caseClientId } }) },
    {
      name: 'masraf e-postası', actionCode: 'EXPENSE_REQUEST_SEND',
      seed: async () => ({
        targetType: 'ExpenseRequest', savedIntent: { y8: 'masraf' },
        targetRef: (await db.expenseRequest.create({ data: { tenantId, caseId, clientId, createdById: id.talep, totalAmount: 500, currency: 'TRY', gateType: 'NON_BLOCKING' } })).id,
      }),
    },
    { name: 'mali bildirim', actionCode: 'CLIENT_FINANCIAL_DISCLOSURE_APPROVE', owned: true, seed: async () => ({ targetType: 'ClientFinancialDisclosureVersion', targetRef: await version(), savedIntent: { y8: 'bildirim' } }) },
  ];
  type Type = (typeof TYPES)[number];
  const TYPE = Object.fromEntries(TYPES.map((t) => [t.name, t]));

  const open = async (type: Type, over: Partial<Prisma.OfficeApprovalRequestUncheckedCreateInput> = {}) => {
    const approvalId = `y8-${randomUUID()}`;
    const target = await type.seed(approvalId);
    await db.officeApprovalRequest.create({
      data: { id: approvalId, tenantId, actionCode: type.actionCode, requesterUserId: id.talep, ...target, payloadHash: stableJsonHash(target.savedIntent), ...over },
    });
    return approvalId;
  };
  /** Talep, denetim, dosya ve bütün alan satırları (JSON). */
  const snapshot = async () => JSON.stringify([
    await db.officeApprovalRequest.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }), await db.auditLog.count({ where: { tenantId } }),
    await db.case.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }), await db.caseStatusHistory.count({ where: { caseId } }),
    await db.claimItem.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }), await db.collection.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }),
    await db.collectionDisposition.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }), await db.expenseRequest.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }),
    await db.clientPayout.count({ where: { tenantId } }), await db.clientFinancialDisclosureVersion.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }),
  ], (_key, value) => (typeof value === 'bigint' ? String(value) : value));

  const DECISIONS: Array<[string, object]> = [
    ['approve', {}], ['reject', { note: 'Y8 not' }], ['request-revision', { note: 'Y8 not' }], ['approve-with-changes', { replacementSavedIntent: { y8: true } }],
  ];
  const act = (actor: string, approvalId: string, name: string, body: object = {}) => http.post(actor, `/office-approvals/${approvalId}/${name}`, body);
  const detail = (actor: string, approvalId: string) => http.get(actor, `/office-approvals/${approvalId}`);
  const inbox = async (actor: string) => {
    const res = await http.get(actor, '/office-approvals/inbox');
    expect(res.status).toBe(200);
    return res.body.data as Array<{ id: string; independentApproverCount: number | null; canDecide: boolean }>;
  };
  const NOT_FOUND = { statusCode: 404, message: 'Onay talebi bulunamadı.', error: 'Not Found' };
  /** Yanıt, aynı kişinin var olmayan talebe aldığı yanıtla birebir aynıdır. */
  const expectMissing = async (actor: string, approvalId: string, name: string, body: object = {}) => {
    const real = await act(actor, approvalId, name, body);
    const absent = await act(actor, missing, name, body);
    expect([name, real.status, real.body]).toEqual([name, 404, NOT_FOUND]);
    expect([absent.status, absent.body]).toEqual([real.status, real.body]);
  };

  describe.each(TYPES.map((t) => [t.name, t] as const))('%s', (_name, type) => {
    it('dosyayı göremeyen ortak, ADMIN rollü ortak ve başka büro: kutuda yok, ayrıntı ve bütün kararlar var olmayan taleple aynı 404; hiçbir satır değişmez', async () => {
      const approvalId = await open(type);
      const before = await snapshot();
      for (const key of ['ilgisiz', 'adminOrtak', 'baskaBuro'] as const) {
        expect((await inbox(id[key])).map((row) => row.id)).not.toContain(approvalId);
        const [seen, absent] = [await detail(id[key], approvalId), await detail(id[key], missing)];
        expect([key, seen.status, seen.body]).toEqual([key, 404, NOT_FOUND]);
        expect(absent.body).toEqual(seen.body);
        for (const [name, body] of [...DECISIONS, ['cancel', {}] as [string, object]]) await expectMissing(id[key], approvalId, name, body);
      }
      expect(await snapshot()).toBe(before);
    });

    it.each(['bagli', 'tumu'] as const)('%s: kutuda ve ayrıntıda görür, sayım 2; canDecide ile karar sonucu aynıdır', async (key) => {
      const approvalId = await open(type);
      const row = (await inbox(id[key])).find((r) => r.id === approvalId);
      const seen = await detail(id[key], approvalId);
      const expected = { independentApproverCount: 2, canDecide: !type.owned };
      expect(row).toMatchObject(expected);
      expect([seen.status, seen.body.data]).toEqual([200, expect.objectContaining(expected)]);
      expect(seen.body.data).not.toHaveProperty('blockedReason');
      const decided = await act(id[key], approvalId, 'request-revision', { note: 'Y8 not' });
      const status = (await db.officeApprovalRequest.findUniqueOrThrow({ where: { id: approvalId } })).status;
      if (type.owned) expect([decided.status, status]).toEqual([409, 'PENDING_APPROVAL']);
      else expect([decided.status, decided.body.message, status]).toEqual([201, undefined, 'REVISION_REQUESTED']);
    });

    it('talep sahibi dosyayı görmese de talebini görür ve geri çeker; karara bağlaması var olmayan taleple aynı 404', async () => {
      const approvalId = await open(type);
      const mine = await http.get(id.talep, '/office-approvals/mine');
      expect((mine.body.data as Array<{ id: string }>).map((r) => r.id)).toContain(approvalId);
      const seen = await detail(id.talep, approvalId);
      expect([seen.status, seen.body.data.canCancel]).toEqual([200, !type.owned]);
      for (const [name, body] of DECISIONS) await expectMissing(id.talep, approvalId, name, body);
      const cancelled = await act(id.talep, approvalId, 'cancel');
      expect(cancelled.status).toBe(type.owned ? 409 : 201);
    });

    it('bayrak kapalı: ilişkisiz ortak görür ve karar verir; mali talepte yalnız iki mali yetkili sayılır (soru 51-B); kapsam servisi hiç çağrılmaz', async () => {
      flag.off();
      await appointSecondFinanceApprover(db, tenantId, id.ilgisiz);
      const spy = jest.spyOn(CaseViewScopeService.prototype, 'scopeWhere');
      try {
        const approvalId = await open(type);
        const seen = await detail(id.ilgisiz, approvalId);
        expect([seen.status, seen.body.data.independentApproverCount, seen.body.data.canDecide]).toEqual([200, type.actionCode === 'CHANGE_STATUS' ? 4 : 2, !type.owned]);
        expect((await inbox(id.ilgisiz)).map((row) => row.id)).toContain(approvalId);
        expect((await act(id.ilgisiz, approvalId, 'request-revision', { note: 'Y8 not' })).status).toBe(type.owned ? 409 : 201);
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
        await appointSecondFinanceApprover(db, tenantId, id.tumu);
      }
    });
  });

  // ───────────────────────── Onaylama (alan eşitlemesi dahil) ─────────────────────────
  it('bağlı onaycının onayı yazılır: talep APPROVED, denetim kaydı oluşur', async () => {
    const approvalId = await open(TYPE['müvekkile ödeme']);
    expect((await act(id.bagli, approvalId, 'approve')).status).toBe(201);
    expect(await db.officeApprovalRequest.findUniqueOrThrow({ where: { id: approvalId } })).toMatchObject({ status: 'APPROVED', approverUserId: id.bagli });
    expect(await db.auditLog.count({ where: { tenantId, entityId: approvalId } })).toBe(1);
  });

  // ───────────────────────── Yürütme ve uzlaştırma ─────────────────────────
  const approvedStatusChange = (over: Partial<Prisma.OfficeApprovalRequestUncheckedCreateInput> = {}) =>
    open(TYPE['durum değişikliği'], { status: 'APPROVED', approverUserId: id.bagli, decidedAt: new Date(), ...over });

  it('execute / reconcile: dosyayı görmeyen ADMIN ortak var olmayan taleple aynı 404 alır (tür reddi de sızmaz); satır ve dosya değişmez', async () => {
    const targets = [await approvedStatusChange(), await approvedStatusChange({ executionStatus: 'RUNNING', runningStartedAt: new Date() }), await open(TYPE['tahsilat iptali'], { status: 'APPROVED' })];
    const before = await snapshot();
    for (const target of targets) for (const name of ['execute', 'reconcile']) await expectMissing(id.adminOrtak, target, name);
    expect(await snapshot()).toBe(before);
  });

  it('execute: dosyayı gören ADMIN yürütür; reconcile: aynı kişi için dosya kapısı açılır (kanıt yoksa sonuç belirsiz kalır)', async () => {
    const running = await approvedStatusChange({ executionStatus: 'RUNNING', runningStartedAt: new Date() });
    const reconciled = await act(id.adminBagli, running, 'reconcile');
    expect([reconciled.status, reconciled.body.data?.reconciled]).toEqual([201, false]);
    // Bekleyen mali kapanış durum değişikliğini kendi kuralıyla durdurur; önceki testlerin açık talepleri kapatılır.
    await db.officeApprovalRequest.updateMany({ where: { tenantId, status: 'PENDING_APPROVAL' }, data: { status: 'CANCELLED' } });
    const target = await approvedStatusChange();
    const done = await act(id.adminBagli, target, 'execute');
    expect([done.status, done.body.data?.executionStatus]).toEqual([201, 'SUCCEEDED']);
    expect((await db.case.findUniqueOrThrow({ where: { id: caseId } })).caseStatus).toBe('DERKENAR');
    await db.case.update({ where: { id: caseId }, data: { caseStatus: 'DERDEST' } });
  });

  // ───────────────────────── Yarış: ön kontrolden sonra dosya bağı kalkar ─────────────────────────
  /** İşlem aktörün satır kilidinde beklerken dosya bağı kalkar; işlem kilidi alınca kapsamı yeniden okumalıdır. */
  const loseAccessWhileWaiting = async (key: 'bagli' | 'adminBagli' | 'devralan', call: () => PromiseLike<{ status: number; body: unknown }>) => {
    let pending!: Promise<{ status: number; body: unknown }>;
    try {
      await db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "Lawyer" WHERE "id" = ${card[key]} FOR UPDATE`;
        const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
        pending = Promise.resolve(call());
        let blocked = false;
        for (let i = 0; i < 100 && !blocked; i++) {
          blocked = (await db.$queryRaw<unknown[]>`SELECT 1 FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`).length > 0;
          if (!blocked) await new Promise((done) => setTimeout(done, 50));
        }
        expect(blocked).toBe(true);
        await tx.caseLawyer.deleteMany({ where: { caseId, lawyerId: card[key] } });
      }, { timeout: 20_000 });
      return await pending;
    } finally {
      await db.caseLawyer.deleteMany({ where: { caseId, lawyerId: card[key] } });
      await db.caseLawyer.create({ data: { caseId, lawyerId: card[key] } });
    }
  };

  it.each(DECISIONS)('%s: ön kontrolü geçtikten sonra dosya bağı kalkan onaycı kilit altında 404 alır; hiçbir satır yazılmaz', async (name, body) => {
    const approvalId = await open(TYPE['tahsilat dağıtımı']);
    const before = await snapshot();
    const res = await loseAccessWhileWaiting('bagli', () => act(id.bagli, approvalId, name, body));
    expect([res.status, res.body]).toEqual([404, NOT_FOUND]);
    expect(await snapshot()).toBe(before);
  });

  it('süreli devirle karar veren: ön kontrolden sonra dosya bağı kalkınca devir reddi değil, var olmayan taleple aynı 404 alır; satır yazılmaz', async () => {
    await db.caseLawyer.create({ data: { caseId, lawyerId: card.devralan } });
    try {
      const at = (delta: number) => new Date(Date.now() + delta).toISOString();
      const granted = await http.post(id.bagli, '/approval-delegations', { delegateUserId: id.devralan, actionCodes: ['CHANGE_STATUS'], startsAt: at(-60_000), endsAt: at(3_600_000) });
      expect(granted.status).toBe(201);
      const approvalId = await open(TYPE['durum değişikliği']);
      expect((await detail(id.devralan, approvalId)).body.data).toMatchObject({ canDecide: true, viaDelegation: true });
      const before = await snapshot();
      const res = await loseAccessWhileWaiting('devralan', () => act(id.devralan, approvalId, 'approve'));
      expect([res.status, res.body]).toEqual([404, NOT_FOUND]);
      expect(await snapshot()).toBe(before);
    } finally {
      await db.approvalDelegation.deleteMany({ where: { tenantId } });
      await db.caseLawyer.deleteMany({ where: { caseId, lawyerId: card.devralan } });
    }
  });

  it('execute: ön kontrolden sonra dosya bağı kalkan ADMIN yürütemez; talep NOT_RUN, dosya durumu aynı kalır', async () => {
    const approvalId = await approvedStatusChange();
    const before = await snapshot();
    const res = await loseAccessWhileWaiting('adminBagli', () => act(id.adminBagli, approvalId, 'execute'));
    expect([res.status, res.body]).toEqual([404, NOT_FOUND]);
    expect(await snapshot()).toBe(before);
  });

  // ───────────────────────── Sayım sıfır: ayrı neden ─────────────────────────
  it('yeterli onaycı var ama hiçbiri dosyayı görmüyor: sayım 0, neden NO_APPROVER_WITH_CASE_ACCESS; onaycı dosyaya eklenince karara açılır', async () => {
    const kapali = await newCase();
    await appointSecondFinanceApprover(db, tenantId, id.ilgisiz); // soru 51-B: dosyaya sonradan eklenen ortak mali yetkilidir
    await db.permissionGrant.updateMany({ where: { tenantId, subjectUserId: id.tumu, permissionKey: CASE_VIEW_ALL_KEY }, data: { effect: 'DENY' } });
    try {
      const approvalId = await open(TYPE['mali kapanış'], { targetRef: kapali });
      const shown = async () => (await detail(id.talep, approvalId)).body.data;
      expect(await shown()).toMatchObject({ independentApproverCount: 0, canDecide: false, canCancel: true, blockedReason: 'NO_APPROVER_WITH_CASE_ACCESS' });
      for (const key of ['bagli', 'ilgisiz', 'tumu', 'adminOrtak'] as const) await expectMissing(id[key], approvalId, 'request-revision', { note: 'Y8 not' });
      await db.caseLawyer.create({ data: { caseId: kapali, lawyerId: card.ilgisiz } });
      const after = await shown();
      expect(after.independentApproverCount).toBe(1);
      expect(after).not.toHaveProperty('blockedReason');
      expect((await act(id.ilgisiz, approvalId, 'request-revision', { note: 'Y8 not' })).status).toBe(201);
      flag.off();
      const off = await open(TYPE['mali kapanış'], { targetRef: await newCase() });
      expect((await detail(id.talep, off)).body.data).toMatchObject({ independentApproverCount: 2 }); // soru 51-B: dört ortaktan yalnız iki mali yetkili
    } finally {
      await appointSecondFinanceApprover(db, tenantId, id.tumu);
      await db.permissionGrant.updateMany({ where: { tenantId, subjectUserId: id.tumu, permissionKey: CASE_VIEW_ALL_KEY }, data: { effect: 'ALLOW' } });
    }
  });

  it('mali bildirimde de aynı neden yazılır', async () => {
    await db.permissionGrant.updateMany({ where: { tenantId, subjectUserId: id.tumu, permissionKey: CASE_VIEW_ALL_KEY }, data: { effect: 'DENY' } });
    await db.caseLawyer.deleteMany({ where: { caseId, lawyerId: card.bagli } });
    try {
      const approvalId = await open(TYPE['mali bildirim']);
      expect((await detail(id.talep, approvalId)).body.data).toMatchObject({ independentApproverCount: 0, blockedReason: 'NO_APPROVER_WITH_CASE_ACCESS' });
    } finally {
      await db.caseLawyer.create({ data: { caseId, lawyerId: card.bagli } });
      await db.permissionGrant.updateMany({ where: { tenantId, subjectUserId: id.tumu, permissionKey: CASE_VIEW_ALL_KEY }, data: { effect: 'ALLOW' } });
    }
  });

  // ───────────────────────── Dosyası çözülemeyen talep ─────────────────────────
  it.each([
    ['tanınmayan tür', () => ({ targetType: 'BILINMEYEN_TUR', targetRef: caseId })],
    ['silinmiş dosya', async () => {
      const targetRef = await newCase();
      await db.case.delete({ where: { id: targetRef } });
      return { actionCode: 'CHANGE_STATUS', targetRef };
    }],
    ['silinmiş hedef', () => ({ actionCode: 'COLLECTION_VOID', targetType: 'COLLECTION', targetRef: missing })],
    ['başka büronun dosyası', () => ({ targetRef: otherCaseId })],
    ['niyetinde dosya olmayan ödeme', () => ({ actionCode: 'CLIENT_PAYOUT_POST', targetType: 'CLIENT_PAYOUT_REQUEST', targetRef: missing, savedIntent: {} })],
  ])('%s: büro geneli izinli ortak dahil herkese kapalı (404); talep sahibi doğru nedeni görür ve geri çeker', async (_label, over) => {
    const approvalId = await open(TYPE['mali kapanış'], await over());
    for (const key of ['bagli', 'tumu'] as const) {
      expect((await inbox(id[key])).map((row) => row.id)).not.toContain(approvalId);
      expect((await detail(id[key], approvalId)).body).toEqual(NOT_FOUND);
      await expectMissing(id[key], approvalId, 'approve');
    }
    // Dosyaya onaycı eklemek ya da izin vermek bu talebi açmaz: "dosyayı gören onaycı yok" değil, "bulunamıyor" yazar.
    const seen = await detail(id.talep, approvalId);
    expect([seen.status, seen.body.data]).toEqual([200, expect.objectContaining({ independentApproverCount: null, canDecide: false, canCancel: true, blockedReason: 'APPROVAL_CASE_NOT_FOUND' })]);
    expect((await act(id.talep, approvalId, 'cancel')).status).toBe(201);
  });
});

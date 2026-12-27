// Modül grafiği pdf-poppler'a uzanır; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { buildScopeApp, CASE_NOT_FOUND, expectHiddenResponse, scopeFlag } from '../../../../test/p3-scope-world';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { CaseBalanceModule } from '../../case-balance/case-balance.module';
import { CASE_VIEW_ALL_KEY } from '../../case/case-view-scope';
import { CaseViewScopeService } from '../../case/case-view-scope.service';
import { CaseModule } from '../../case/case.module';
import { cleanupRemainingWorld, createRemainingWorld, createWorldUser, RemainingWorld } from '../../expense-request/__tests__/expense-remaining-world.fixture';
import { ExpenseRequestModule } from '../../expense-request/expense-request.module';
import { EXPENSE_VIEW_ALL_KEY, EXPENSE_VIEW_SCOPE_FLAG } from '../../expense-request/expense-view-scope';
import { PolicyEngineModule } from '../../policy-engine/policy-engine.module';
import { UyapModule } from '../../uyap/uyap.module';
import { PrismaService } from '../../../prisma/prisma.service';
import { WorkScopePermissionService } from '../../work-scope-permission/work-scope-permission.service';
import { StageTriggerModule } from '../stage-trigger.module';

/**
 * Y-78 — dosyayı gören ama bütün masraflarını göremeyen kişi, bakiyeyi okuma ucu dışındaki yanıtlardan da öğrenemez: avans yazım
 * yanıtları, "yetersiz bakiye" iletisi, UYAP gönderim hazırlığı (üç uç) ve dosya silme reddi. İş kararı, yazım ve engel aynıdır;
 * yalnız tutar / adet yerine neden yazılır. Bayrak kapalıyken yanıt ve sorgular aynıdır.
 * Gerçek HTTP + tek kullanımlık PostgreSQL; bütün kayıtlar sentetiktir, UYAP gönderimi yapılmaz.
 */
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Advance disclosure expense view scope requires TEST_DATABASE_URL in CI.');
const describeDb = url ? describe : describe.skip;

const NOTICE =
  'Bu dosyadaki tüm masrafları görme yetkiniz olmadığı için masraf avansı bakiyesi, talep adedi ve toplamı gösterilmiyor. Gerekiyorsa büro yöneticinizden masraf görüntüleme ve müvekkil mali bilgisi izni isteyin.';
const PACKAGE_TOTAL = 700;

describeDb('Y-78 — bakiye, talep adedi ve toplam veren kalan yollar (gerçek HTTP + tek kullanımlık PostgreSQL)', () => {
  jest.setTimeout(300_000);
  const caseFlag = scopeFlag();
  const expenseFlag = scopeFlag(EXPENSE_VIEW_SCOPE_FLAG);
  const uyapFlag = scopeFlag('UYAP_AVAILABLE');
  let db: PrismaClient;
  let app: INestApplication;
  let w: RemainingWorld;
  const actors = {} as Record<'none' | 'granted' | 'outsider' | 'adminNone' | 'adminGranted', string>;

  const send = (method: 'get' | 'post' | 'delete', actor: string, path: string, body: object = {}) => {
    const call = request(app.getHttpServer())[method](path).set('x-test-user-id', actor).set('Idempotency-Key', randomUUID());
    return method === 'post' ? call.send(body) : call;
  };
  const balance = (actor: string, path: string, amount: number, extra: object = {}, caseId = w.caseId) =>
    send('post', actor, `/cases/${caseId}/balance/${path}`, { amount, currency: 'TRY', source: 'manual', ...extra });
  const actual = (actor: string, amount: number, postingKey: string) =>
    send('post', actor, `/cases/${w.caseId}/balance/expense-actual`, { amount, currency: 'TRY', postingKey });
  /** Hazırlığın üç ucu; aynı karar gövdesini döndürür (denetim izi kimliği hariç). */
  const prepareAll = async (actor: string, caseId = w.caseId) => {
    const results = [
      await send('post', actor, `/cases/${caseId}/uyap/prepare`),
      await send('post', actor, `/cases/${caseId}/stage-trigger`, { eventCode: 'EVT_UYAP_SEND_CLICKED' }),
      await send('post', actor, `/cases/${caseId}/operations`, { operationCode: 'EVT_UYAP_SEND_CLICKED', amount: 1 }),
    ];
    const bodies = results.map((res) => {
      expect(res.status).toBe(201);
      const { cpeTraceId: _trace, ...body } = res.body as Record<string, unknown>;
      return body;
    });
    expect(bodies[1]).toEqual(bodies[0]);
    expect(bodies[2]).toEqual(bodies[0]);
    return bodies[0];
  };
  const stored = async () => Number((await db.caseBalance.findUniqueOrThrow({ where: { caseId: w.caseId } })).balance);
  const ledgerCount = () => db.balanceLedger.count({ where: { tenantId: w.tenantId } });

  const mk = async (key: string, role: 'ADMIN' | 'USER', grants: string[]) => {
    const userId = await createWorldUser(db, w, key, role);
    const lawyer = await db.lawyer.create({ data: { tenantId: w.tenantId, userId, name: 'Synthetic', surname: key, lawyerRank: 'PARTNER' } });
    for (const permissionKey of grants) {
      await db.permissionGrant.create({ data: { tenantId: w.tenantId, subjectUserId: userId, permissionKey, effect: 'ALLOW', scope: 'GLOBAL' } });
    }
    return { userId, lawyerId: lawyer.id };
  };

  beforeAll(async () => {
    uyapFlag.on();
    db = new PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [CaseModule, ExpenseRequestModule, CaseBalanceModule, StageTriggerModule, UyapModule, PolicyEngineModule]);
  });
  afterAll(async () => {
    caseFlag.restore();
    expenseFlag.restore();
    uyapFlag.restore();
    await app?.close();
    await db.$disconnect();
  });
  beforeEach(async () => {
    caseFlag.off();
    expenseFlag.off();
    w = await createRemainingWorld(db);
    const none = await mk('none', 'USER', [CASE_VIEW_ALL_KEY]);
    const granted = await mk('granted', 'USER', [CASE_VIEW_ALL_KEY, EXPENSE_VIEW_ALL_KEY]);
    Object.assign(actors, {
      none: none.userId,
      granted: granted.userId,
      outsider: (await mk('outsider', 'USER', [])).userId,
      adminNone: (await mk('admin-none', 'ADMIN', [CASE_VIEW_ALL_KEY])).userId,
      adminGranted: (await mk('admin-granted', 'ADMIN', [CASE_VIEW_ALL_KEY, EXPENSE_VIEW_ALL_KEY])).userId,
    });
    const poa = await db.clientPowerOfAttorney.create({
      data: { tenantId: w.tenantId, clientId: w.clientId, dateIssued: new Date('2026-01-10'), status: 'ACTIVE', isActive: true, isLimited: false, scopeType: 'GENEL' },
    });
    for (const { lawyerId } of [none, granted]) await db.poaLawyer.create({ data: { tenantId: w.tenantId, poaId: poa.id, lawyerId } });
    await db.costPackage.create({
      data: { tenantId: w.tenantId, code: 'UYAP_PRE', name: 'Sentetik paket', isSystem: true, items: { create: [{ itemCode: 'SABIT', label: 'Sabit', defaultAmount: PACKAGE_TOTAL, sortOrder: 1 }] } },
    });
    const paid = await send('post', w.adminId, `/expense-requests/${w.expenseRequestId}/payment`, {
      amount: 333, paymentDate: '2026-02-01T10:00:00.000Z', method: 'BANK_TRANSFER', idempotencyKey: `y78-${w.suffix}`,
    });
    expect(paid.status).toBe(201);
    expect(await stored()).toBe(333);
  });
  afterEach(async () => {
    caseFlag.off();
    expenseFlag.off();
    await db.costPackage.deleteMany({ where: { tenantId: w.tenantId } });
    await db.poaLawyer.deleteMany({ where: { tenantId: w.tenantId } });
    await db.clientPowerOfAttorney.deleteMany({ where: { tenantId: w.tenantId } });
    await cleanupRemainingWorld(db, w);
    expect(await db.tenant.count({ where: { id: { in: [w.tenantId, w.foreignTenantId] } } })).toBe(0);
  });

  it('avans girişi, düşümü ve gerçekleşen masraf: kayıt aynen yazılır, yeni bakiye yerine neden döner', async () => {
    const ledgerId = expect.any(String);
    // Bayrak kapalı: bugünkü yanıt aynen, yeni alan yok.
    expect((await balance(actors.none, 'credit', 100)).body).toEqual({ success: true, newBalance: 433, ledgerId });
    expect((await balance(actors.none, 'debit', 33)).body).toEqual({ success: true, newBalance: 400, ledgerId, isLow: expect.any(Boolean) });
    const plain = await actual(actors.adminNone, 10, `acik-${w.suffix}`);
    expect([plain.status, plain.body]).toEqual([201, { success: true, alreadyPosted: false, ledgerId, newBalance: 390, notification: expect.any(Object) }]);

    expenseFlag.on();
    const before = await ledgerCount();
    const credited = await balance(actors.none, 'credit', 100);
    expect([credited.status, credited.body]).toEqual([201, { success: true, newBalance: null, ledgerId, balanceNotice: NOTICE }]);
    expect(await stored()).toBe(490);
    const debited = await balance(actors.none, 'debit', 40);
    expect([debited.status, debited.body]).toEqual([201, { success: true, newBalance: null, isLow: null, ledgerId, balanceNotice: NOTICE }]);
    expect(await stored()).toBe(450);
    const key = `gizli-${w.suffix}`;
    for (const alreadyPosted of [false, true]) {
      const posted = await actual(actors.adminNone, 50, key); // ikinci istek aynı anahtarın tekrarıdır
      expect([posted.status, posted.body]).toEqual([
        201, { success: true, alreadyPosted, ledgerId, newBalance: null, notification: expect.any(Object), balanceNotice: NOTICE },
      ]);
      expect(await stored()).toBe(400);
    }
    expect(await ledgerCount()).toBe(before + 3);

    // Bütün masrafları gören kişi bugünkü yanıtı alır.
    expect((await balance(actors.granted, 'credit', 1)).body).toEqual({ success: true, newBalance: 401, ledgerId });
    expect((await actual(actors.adminGranted, 1, `izinli-${w.suffix}`)).body).toMatchObject({ newBalance: 400 });
  });

  it('yetersiz bakiye: ret aynı 400, mevcut tutar yalnız bütün masrafları görene yazılır; hiçbir kayıt yazılmaz', async () => {
    const plain = { statusCode: 400, error: 'Bad Request', message: 'Yetersiz bakiye. Mevcut: 333,00 TL, Gerekli: 9.000,00 TL' };
    const attempts = (user: string, admin: string) => [
      () => balance(user, 'debit', 9000),
      () => actual(admin, 9000, `yetersiz-${w.suffix}`),
    ];
    const before = await ledgerCount();
    for (const run of attempts(actors.none, actors.adminNone)) expect((await run()).body).toEqual(plain);
    expenseFlag.on();
    for (const run of attempts(actors.granted, actors.adminGranted)) expect((await run()).body).toEqual(plain);
    for (const run of attempts(actors.none, actors.adminNone)) {
      const res = await run();
      expect([res.status, res.body]).toEqual([400, { ...plain, message: `Yetersiz bakiye. ${NOTICE}` }]);
    }
    expect([await ledgerCount(), await stored()]).toEqual([before, 333]);
  });

  it('UYAP hazırlığı: engel, masraf penceresi ve hazır kararı aynı kalır; adet, toplam ve bakiye yazılmaz', async () => {
    const blockedText = '1 adet ödenmemiş masraf talebi var. Toplam: 667.00 TL';
    const states = [
      {
        enter: async () => undefined,
        open: { action: 'BLOCKED', blockReason: blockedText, suggestion: { title: 'Masraf karşılanmadı', description: blockedText } },
        hidden: {
          action: 'BLOCKED',
          blockReason: `Ödenmemiş masraf talebi olduğu için UYAP işlemi yapılamaz. ${NOTICE}`,
          suggestion: { title: 'Masraf karşılanmadı', description: `Ödenmemiş masraf talebi olduğu için UYAP işlemi yapılamaz. ${NOTICE}` },
        },
      },
      {
        enter: () => db.expenseRequest.update({ where: { id: w.expenseRequestId }, data: { status: 'PAID', paidTotal: 1000 } }),
        open: {
          action: 'OPEN_EXPENSE_MODAL',
          blockReason: 'Yetersiz bakiye. Gerekli: 700,00 TL, Mevcut: 333,00 TL',
          suggestion: { title: 'Sentetik paket için masraf gerekiyor', description: 'Toplam: 700,00 TL', packageCode: 'UYAP_PRE' },
        },
        hidden: {
          action: 'OPEN_EXPENSE_MODAL',
          blockReason: `Yetersiz bakiye. ${NOTICE}`,
          suggestion: { title: 'Sentetik paket için masraf gerekiyor', description: 'Toplam: 700,00 TL', packageCode: 'UYAP_PRE' },
        },
      },
      {
        enter: () => db.caseBalance.update({ where: { caseId: w.caseId }, data: { balance: 811 } }),
        open: {
          action: 'READY', caseStatus: 'READY_FOR_UYAP',
          suggestion: { title: 'Masraf kontrolü tamamlandı', description: 'Masraf avansı yeterli (811,00 TL). Bu sonuç UYAP gönderimi yapmaz; gönderim yetkisi ayrıca denetlenir.', packageCode: 'UYAP_PRE' },
        },
        hidden: {
          action: 'READY', caseStatus: 'READY_FOR_UYAP',
          suggestion: { title: 'Masraf kontrolü tamamlandı', description: `Masraf avansı yönünden engel yok. Bu sonuç UYAP gönderimi yapmaz; gönderim yetkisi ayrıca denetlenir. ${NOTICE}`, packageCode: 'UYAP_PRE' },
        },
      },
    ];
    for (const { enter, open, hidden } of states) {
      await enter();
      expenseFlag.off();
      expect(await prepareAll(actors.none)).toEqual(open);
      expenseFlag.on();
      expect(await prepareAll(actors.none)).toEqual(hidden);
      expect(await prepareAll(actors.granted)).toEqual(open);
    }
    // Avans kaydının olmadığı da bakiye bilgisidir.
    await db.balanceLedger.deleteMany({ where: { tenantId: w.tenantId } });
    await db.caseBalance.deleteMany({ where: { caseId: w.caseId } });
    expect(await prepareAll(actors.none)).toEqual(states[1].hidden);
    expect((await prepareAll(actors.granted)).blockReason).toBe('Yetersiz bakiye. Gerekli: 700,00 TL, Mevcut: avans kaydı yok');
    expect(await db.uyapRequestLog.count({ where: { caseId: w.caseId } })).toBe(0);
  });

  // Owner kararı 27.12.2026, soru 61 (A): borçludan tahsilatın adedi de aynı izne bağlıdır.
  it('dosya silme reddi: mali kaydın türü ve adedi yalnız bütün masrafları görene yazılır', async () => {
    const remove = (actor: string) => send('delete', actor, `/cases/${w.caseId}`);
    const open = await remove(actors.adminNone);
    expect([open.status, open.body.code]).toEqual([409, 'CASE_DELETE_FINANCIAL_ACTIVITY']);
    expect(open.body.message).toContain('1 masraf talebi (ExpenseRequest)');
    expect(open.body.message).toContain('1 tahsilat (Collection), ');
    expenseFlag.on();
    expect((await remove(actors.adminGranted)).body).toEqual(open.body);
    const hidden = await remove(actors.adminNone);
    expect([hidden.status, hidden.body.code]).toEqual([409, 'CASE_DELETE_FINANCIAL_ACTIVITY']);
    expect(hidden.body.message).toBe(
      open.body.message.replace('1 tahsilat (Collection), ', '').replace('1 masraf talebi (ExpenseRequest)', 'müvekkil mali kaydı (görme yetkiniz olmadığı için bulunup bulunmadığı, türü ve adedi gösterilmiyor)'),
    );
    expect(await db.case.count({ where: { id: w.caseId } })).toBe(1);
  });

  // Sahibi bekleyen gider büronun BÜTÜN müvekkillerine mali izin ister (soru 14-A): izni eksik kişinin yanıtı kayıttan sonra da aynıdır.
  it('dosya silme reddi: sahibi bekleyen gider sayılır, varlığı yalnız bütün müvekkillere mali izni olana yazılır', async () => {
    const saved = process.env.OFFICE_CLIENT_FINANCE_SCOPE;
    const remove = async (actor: string, caseId = w.caseId) => {
      const { status, body } = await send('delete', actor, `/cases/${caseId}`);
      return { status, code: body.code, message: body.message };
    };
    const grant = (subjectUserId: string, clientId: string) =>
      db.permissionGrant.create({ data: { tenantId: w.tenantId, subjectUserId, permissionKey: `office.client_finance.view:${clientId}`, effect: 'ALLOW', scope: 'GLOBAL' } });
    const record = (caseId: string) => db.unownedExpense.create({
      data: {
        tenantId: w.tenantId, caseId, amount: '777.43', currency: 'TRY', expenseDate: new Date('2026-02-20'), description: 'Sentetik makbuz', reason: 'Sentetik gerekçe',
        documentRef: 'sentetik-evrak', approvalRequestId: randomUUID(), createdById: w.adminId, approvedById: actors.adminGranted,
      },
    });
    const { type } = await db.case.findUniqueOrThrow({ where: { id: w.caseId } });
    const emptyCase = (key: string, clientId: string | null) =>
      db.case.create({ data: { tenantId: w.tenantId, fileNumber: `${key}-${w.suffix}`, type, clientId } as never });
    const second = await db.client.create({ data: { tenantId: w.tenantId, type: 'INDIVIDUAL', firstName: 'Synthetic', lastName: 'Ikinci' } });
    const [bare, other] = [await emptyCase('BOS', null), await emptyCase('OTEKI', second.id)];
    const HIDDEN = 'müvekkil mali kaydı (görme yetkiniz olmadığı için bulunup bulunmadığı, türü ve adedi gösterilmiyor)';
    const PARTIAL = 'müvekkil mali kaydı (tamamını görme yetkiniz olmadığı için başka kayıt bulunup bulunmadığı gösterilmiyor)';
    try {
      delete process.env.OFFICE_CLIENT_FINANCE_SCOPE;
      const { adminNone: none, adminGranted: partial } = actors;
      const full = (await mk('admin-full', 'ADMIN', [CASE_VIEW_ALL_KEY, EXPENSE_VIEW_ALL_KEY])).userId;
      for (const [user, client] of [[partial, w.clientId], [full, w.clientId], [full, second.id]]) await grant(user, client);
      const before = [await remove(none), await remove(partial), await remove(full)];
      expect(before[0].message).toContain(HIDDEN);
      expect(before[1].message).toContain(PARTIAL);
      expect(before[1].message).toContain('1 masraf talebi (ExpenseRequest)');
      expect(before[2].message).not.toContain('görme yetkiniz');

      for (const caseId of [w.caseId, bare.id]) await record(caseId);
      expect([await remove(none), await remove(partial)]).toEqual(before.slice(0, 2));
      const seen = await remove(full);
      expect([seen.status, seen.code]).toEqual([409, 'CASE_DELETE_FINANCIAL_ACTIVITY']);
      expect(seen.message).toContain('1 sahibi bekleyen gider (UnownedExpense)');

      // Dosyada başka iz yokken de ret, öteki gizli mali kayıtlarla aynı genel cümledir; tür, adet ve tutar yazılmaz.
      expect(await remove(none, bare.id)).toEqual({
        status: 409, code: 'CASE_DELETE_FINANCIAL_ACTIVITY',
        message: `Dosya silinemez: hukuki/finansal geçmişi var (${HIDDEN}). İz taşıyan dosyalar kalıcı silinemez; kapatma veya arşivleme kullanın.`,
      });
      process.env.OFFICE_CLIENT_FINANCE_SCOPE = 'off';
      expect((await remove(none, bare.id)).message).toContain('(1 sahibi bekleyen gider (UnownedExpense))');
      expect(await db.case.count({ where: { id: { in: [w.caseId, bare.id] } } })).toBe(2);
    } finally {
      if (saved === undefined) delete process.env.OFFICE_CLIENT_FINANCE_SCOPE;
      else process.env.OFFICE_CLIENT_FINANCE_SCOPE = saved;
      // Kayıt silinemez; sentetik büro yalnız test bağlantısında, tetikleyici kapatılarak boşaltılır.
      await db.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = 'replica'`);
        await tx.$executeRaw`DELETE FROM "UnownedExpense" WHERE "tenantId" = ${w.tenantId}`;
      });
      await db.case.deleteMany({ where: { id: { in: [bare.id, other.id] } } });
      await db.client.deleteMany({ where: { id: second.id } });
    }
  });

  it('politika motoru uçları adet, tutar ve bakiye taşımaz (ölçüm)', async () => {
    expenseFlag.on();
    const can = await send('post', actors.none, `/policy-engine/cases/${w.caseId}/can-perform-action`, { actionCode: 'UYAP_SEND' });
    const next = await send('get', actors.none, `/policy-engine/cases/${w.caseId}/next-actions`);
    const history = await send('get', actors.none, `/policy-engine/cases/${w.caseId}/decision-history`);
    // Owner kararı 27.12.2026, soru 4 (E2 onaylanmadı): "işlem yapılabilir mi" ucu işlem kodunu 400 ile reddeder.
    expect([can, next, history].map((res) => res.status)).toEqual([400, 200, 200]);
    for (const res of [can, next, history]) {
      expect(JSON.stringify(res.body)).not.toMatch(/\d+ adet|Toplam|\d TL|[Bb]akiye|totalAmount|paidTotal|newBalance/);
    }
  });

  it('kapsam çözülemezse kısıtlayıcı yön seçilir ama yazım engellenmez; masrafı olmayan dosyada bakiye açıktır; kapsam dışı dosya aynı 404', async () => {
    expenseFlag.on();
    const broken = jest.spyOn(app.get(CaseViewScopeService, { strict: false }), 'expenseFlagScope').mockRejectedValue(new Error('sentetik kesinti'));
    try {
      const res = await balance(actors.granted, 'credit', 7);
      expect([res.status, res.body.newBalance, res.body.balanceNotice]).toEqual([201, null, NOTICE]);
      expect(await stored()).toBe(340);
      expect((await prepareAll(actors.granted)).action).toBe('BLOCKED');
      expect((await balance(actors.granted, 'debit', 9000)).body.message).toBe(`Yetersiz bakiye. ${NOTICE}`);
    } finally {
      broken.mockRestore();
    }
    const empty = (await db.case.create({ data: { tenantId: w.tenantId, type: 'GENERAL_EXECUTION', fileNumber: `Y78-2-${w.suffix}`, clientId: w.clientId, currency: 'TRY' } })).id;
    expect((await balance(actors.none, 'credit', 12, {}, empty)).body).toEqual({ success: true, newBalance: 12, ledgerId: expect.any(String) });
    caseFlag.on();
    expectHiddenResponse(await balance(actors.outsider, 'credit', 5), CASE_NOT_FOUND, [w.caseId]);
    expectHiddenResponse(await send('post', actors.outsider, `/cases/${w.caseId}/uyap/prepare`), CASE_NOT_FOUND, [w.caseId]);
  });

  it('bayrak kapalıyken masraf kapsamı için ek sorgu yapılmaz', async () => {
    const prisma = app.get(PrismaService, { strict: false }); // uygulamanın KENDİ istemcisi
    const count = jest.spyOn(prisma.expenseRequest, 'count');
    const resolve = jest.spyOn(app.get(WorkScopePermissionService, { strict: false }), 'resolve');
    const measure = async (run: () => Promise<unknown>) => {
      count.mockClear();
      resolve.mockClear();
      await run();
      return [count.mock.calls.length, resolve.mock.calls.filter((call) => call[3] === EXPENSE_VIEW_ALL_KEY).length];
    };
    const runs = [
      () => balance(actors.none, 'credit', 1),
      () => balance(actors.none, 'debit', 1),
      () => balance(actors.none, 'debit', 9000),
      () => send('post', actors.none, `/cases/${w.caseId}/uyap/prepare`),
      () => send('delete', actors.adminNone, `/cases/${w.caseId}`),
    ];
    try {
      const off: number[][] = [];
      for (const run of runs) off.push(await measure(run));
      // Silme korumasının kendi sayımı (1) bu işten öncedir.
      expect(off).toEqual([[0, 0], [0, 0], [0, 0], [0, 0], [1, 0]]);
      expenseFlag.on(); // casuslar gerçekten ölçüyor: kapsam çözümü + iki sayım
      const on: number[][] = [];
      for (const run of runs) on.push(await measure(run));
      expect(on).toEqual([[2, 1], [2, 1], [2, 1], [2, 1], [3, 1]]);
    } finally {
      count.mockRestore();
      resolve.mockRestore();
    }
  });
});

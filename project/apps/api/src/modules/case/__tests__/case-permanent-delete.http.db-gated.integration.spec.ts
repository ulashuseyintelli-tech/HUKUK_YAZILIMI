/**
 * Owner kararı 27.12.2026, soru 68 (B) ve "Mali hareket bulunan dosyalarda kalıcı silme olmayacak": gerçek AppModule + HTTP + PostgreSQL.
 * Düzenek: `client-finance-world.fixture.ts`; kayıtlar sentetiktir.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF bu testin kapsamı dışında'); } }));

import { PrismaClient } from '@prisma/client';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { ClientFinanceWorld, Person } from '../../work-scope-permission/__tests__/client-finance-world.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Kalıcı silme testi CI ortamında tek kullanımlık TEST_DATABASE_URL ister.');
const dbDescribe = url ? describe : describe.skip;
const DENIED = 'PERMANENT_DELETE_FINANCE_SCOPE_DENIED';

dbDescribe('soru 68 — mali hareketi olan dosyada kalıcı silme yok; silme bütün müvekkillerin mali iznini ister', () => {
  jest.setTimeout(600_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new ClientFinanceWorld(db, url!, false);
  let seq = 0;

  beforeAll(() => w.start());
  afterAll(async () => {
    await w.stop();
    await db.$disconnect();
  });
  beforeEach(() => w.revokeAll());

  const del = (who: Person, path: string) => request(w.server).delete(`/api${path}`).set('Authorization', `Bearer ${who.token}`);
  const newCase = async (clients: string[]) => {
    const caseId = (await db.case.create({ data: { tenantId: w.tenantId, fileNumber: `SIL-${++seq}-${w.suffix}`, type: 'GENERAL_EXECUTION', clientId: clients[0] ?? null, createdById: w.admin.userId } as never })).id;
    for (const who of [w.admin, w.partner, w.second]) await db.caseLawyer.create({ data: { caseId, lawyerId: who.lawyerId, casePermissions: { canEditFinance: true } } });
    for (const clientId of clients) await db.caseClient.create({ data: { caseId, clientId, role: 'ALACAKLI' } });
    return caseId;
  };
  /** B'nin parası: yalnız avans hareketi (eski sayaçların hiçbiri görmezdi). */
  const advance = async (caseId: string, clientId: string, amount = 777.43) => {
    const balance = await db.caseBalance.create({ data: { tenantId: w.tenantId, caseId, balance: amount } });
    const row = await db.balanceLedger.create({ data: { tenantId: w.tenantId, caseBalanceId: balance.id, type: 'CREDIT', amount, source: 'manual', createdById: w.admin.userId } });
    await db.balanceLedgerOwner.create({ data: { tenantId: w.tenantId, balanceLedgerId: row.id, clientId, basis: 'SELECTED', createdById: w.admin.userId } });
    return balance.id;
  };
  /** Sahibi bekleyen gider (soru 14-A): varlığını yalnız büronun bütün müvekkillerine mali izni olan görür. */
  const unowned = (caseId: string) => db.unownedExpense.create({ data: {
    tenantId: w.tenantId, caseId, amount: 777.43, currency: 'TRY', expenseDate: new Date('2026-07-10'), description: 'Sentetik', reason: 'Sentetik',
    documentRef: `evrak-${caseId}`, approvalRequestId: `onay-${caseId}`, createdById: w.admin.userId, approvedById: w.second.userId,
  } });
  /** Büronun BÜTÜN müvekkillerinin mali izni: kalıcı silmenin koşulu. */
  const allowOffice = async (who: Person) => {
    for (const { id } of await db.client.findMany({ where: { tenantId: w.tenantId }, select: { id: true } })) await w.allow(who, id);
  };
  const exists = async (caseId: string) => (await db.case.count({ where: { id: caseId } })) === 1;

  it('izni eksik kişi: hareket olan ve olmayan dosyada durum kodu ve ileti birebir aynıdır; hiçbir dosya silinmez', async () => {
    const [empty, moved] = [await newCase([w.a, w.b]), await newCase([w.a, w.b])];
    await advance(moved, w.b);
    for (const grants of [[], [w.a]]) {
      await w.revokeAll();
      for (const clientId of grants) await w.allow(w.admin, clientId);
      const [first, second] = [await del(w.admin, `/cases/${empty}`), await del(w.admin, `/cases/${moved}`)];
      expect([first.status, first.body.code]).toEqual([403, DENIED]);
      expect([second.status, second.body]).toEqual([first.status, first.body]);
      expect(JSON.stringify(second.body)).not.toMatch(/777|avans|tahsilat|ödeme|\d+ /i);
    }
    expect([await exists(empty), await exists(moved)]).toEqual([true, true]);
  });

  it('bütün izinleri olan kişi: hareketsiz yanlış dosya silinir; yalnız avansı olan dosya silinmez, yerine geçen yol yazılır', async () => {
    const [empty, moved] = [await newCase([w.a, w.b]), await newCase([w.a, w.b])];
    const balanceId = await advance(moved, w.b);
    await w.allow(w.admin, w.a);
    await w.allow(w.admin, w.b);
    expect((await del(w.admin, `/cases/${empty}`)).status).toBe(200);
    expect(await exists(empty)).toBe(false);
    const refused = await del(w.admin, `/cases/${moved}`);
    expect([refused.status, refused.body.code]).toEqual([409, 'CASE_DELETE_FINANCIAL_ACTIVITY']);
    expect(refused.body.message).toMatch(/mali hareket.*kapatın ya da arşivleyin.*geçersiz işaretleyin ya da ters kayıtla/);
    // Basamaklı silme avansı ve hareketini götürmedi.
    expect([await exists(moved), await db.balanceLedger.count({ where: { caseBalanceId: balanceId } })]).toEqual([true, 1]);
  });

  // Soru 68-B × 14-A: izin ölçüsü DOSYANIN müvekkilleridir. Gizli kayıt silmeyi durdurur; ret onun varlığını, türünü ve adedini söylemez.
  describe('yalnız dosyanın müvekkiline izinli kişi', () => {
    it('hareketsiz dosyayı siler; büronun öteki müvekkilinin izni aranmaz', async () => {
      const caseId = await newCase([w.a]);
      await w.allow(w.admin, w.a);
      expect((await del(w.admin, `/cases/${caseId}`)).status).toBe(200);
      expect(await exists(caseId)).toBe(false);
    });

    it('sahibi bekleyen gider: dosya kalır; ret korumalı bağın genel yanıtıdır, mali kayıttan söz etmez', async () => {
      const secret = await newCase([w.a]);
      await unowned(secret);
      await w.allow(w.admin, w.a);
      const refused = await del(w.admin, `/cases/${secret}`);
      expect([refused.status, refused.body.code]).toEqual([409, 'CASE_DELETE_RESTRICTED_RELATION']);
      expect(JSON.stringify(refused.body)).not.toMatch(/777|sahibi|gider|avans|mali|UnownedExpense/i);
      expect([await exists(secret), await db.unownedExpense.count({ where: { caseId: secret } })]).toEqual([true, 1]);
    });

    it('başka izi de olan dosyada ret, gizli gider varken ve yokken birebir aynıdır', async () => {
      const [plain, secret] = [await newCase([w.a]), await newCase([w.a])];
      for (const caseId of [plain, secret]) await db.due.create({ data: { caseId, type: 'PRINCIPAL', amount: 1000, dueDate: new Date(), description: 'Sentetik' } as never });
      await unowned(secret);
      await w.allow(w.admin, w.a);
      const [one, two] = [await del(w.admin, `/cases/${plain}`), await del(w.admin, `/cases/${secret}`)];
      expect([one.status, one.body.code]).toEqual([409, 'CASE_DELETE_FINANCIAL_ACTIVITY']);
      expect([two.status, two.body]).toEqual([one.status, one.body]);
    });

    it('görebildiği hareketin nedenini okur: dosya bakiyesi yazılır', async () => {
      const caseId = await newCase([w.a]);
      await advance(caseId, w.a);
      await unowned(caseId);
      await w.allow(w.admin, w.a);
      const refused = await del(w.admin, `/cases/${caseId}`);
      expect([refused.status, refused.body.code]).toEqual([409, 'CASE_DELETE_FINANCIAL_ACTIVITY']);
      expect(refused.body.message).toMatch(/mali hareket \(avans/);
      expect(refused.body.message).not.toMatch(/sahibi bekleyen/);
    });
  });

  describe('gizli kayıt yok / var: müvekkilsiz taslak ve masraf kapsamı', () => {
    it('müvekkili yazılmamış boş taslağı izni olmayan kişi de siler; hareket varsa silinmez ve ret hareketi söylemez', async () => {
      const [draft, advanced, waiting] = [await newCase([]), await newCase([]), await newCase([])];
      await db.caseBalance.create({ data: { tenantId: w.tenantId, caseId: advanced, balance: 777.43 } });
      await unowned(waiting);
      expect((await del(w.admin, `/cases/${draft}`)).status).toBe(200);
      const [one, two] = [await del(w.admin, `/cases/${advanced}`), await del(w.admin, `/cases/${waiting}`)];
      expect([one.status, one.body.code]).toEqual([409, 'CASE_DELETE_RESTRICTED_RELATION']);
      expect([two.status, two.body]).toEqual([one.status, one.body]);
      expect(JSON.stringify(one.body)).not.toMatch(/777|sahibi|gider|avans|mali/i);
      expect([await exists(draft), await exists(advanced), await exists(waiting)]).toEqual([false, true, true]);
      await allowOffice(w.admin);
      const seen = await del(w.admin, `/cases/${advanced}`);
      expect([seen.status, seen.body.code]).toEqual([409, 'CASE_DELETE_FINANCIAL_ACTIVITY']);
    });

    it.each(['masraf talebi', 'dosya ekstresi'])('müvekkilsiz dosyada ayrılmış müvekkilden kalan %s: dosya ve kaydı silinmez; yanıt, kalıntı yokken alınandan ayırt edilemez', async (trace) => {
      const leave = async (caseId: string) => (trace === 'masraf talebi'
        ? db.expenseRequest.create({ data: { tenantId: w.tenantId, caseId, clientId: w.b, createdById: w.second.userId, totalAmount: 777.43 } as never })
        : db.clientStatement.create({ data: { tenantId: w.tenantId, clientId: w.b, caseId, periodStart: new Date(), periodEnd: new Date(), openingBalance: 777.43, closingBalance: 777.43, generatedById: w.second.userId } as never }));
      await w.allow(w.admin, w.a);
      // Kişinin gördüğü başka engel (görev) varken: kalıntı var / yok aynı yanıt.
      const [plain, secret, only, waiting] = [await newCase([]), await newCase([]), await newCase([]), await newCase([])];
      for (const caseId of [plain, secret]) await db.task.create({ data: { tenantId: w.tenantId, caseId, title: 'Sentetik görev', createdById: w.admin.userId } as never });
      for (const caseId of [secret, only]) await leave(caseId);
      await unowned(waiting);
      const [one, two] = [await del(w.admin, `/cases/${plain}`), await del(w.admin, `/cases/${secret}`)];
      expect([one.status, one.body.code]).toEqual([409, 'CASE_DELETE_FINANCIAL_ACTIVITY']);
      expect([two.status, two.body]).toEqual([one.status, one.body]);
      // Tek engel kalıntıysa: öteki gizli kayıtlarla aynı genel ret.
      const [three, four] = [await del(w.admin, `/cases/${only}`), await del(w.admin, `/cases/${waiting}`)];
      expect([three.status, three.body.code]).toEqual([409, 'CASE_DELETE_RESTRICTED_RELATION']);
      expect([three.status, three.body]).toEqual([four.status, four.body]);
      // Dosyanın kaydı da silinmez.
      const record = await db.caseInstrument.create({ data: { tenantId: w.tenantId, caseId: only, instrumentType: 'SENET', serialNo: 'S-1', issueDate: new Date(), amount: 777.43 } });
      const refused = await del(w.admin, `/case-instruments/${record.id}`);
      expect([refused.status, refused.body.code]).toEqual([409, 'CASE_RECORD_DELETE_RESTRICTED']);
      for (const caseId of [plain, secret, only, waiting]) expect(await exists(caseId)).toBe(true);
    });

    it('masraf görünüm bayrağı açıkken dosyaya bağlı olmayan, büro geneli masraf izni olmayan kişi: talep yok / var aynı ret', async () => {
      const [plain, secret] = [await newCase([w.a]), await newCase([w.a])];
      await db.expenseRequest.create({ data: { tenantId: w.tenantId, caseId: secret, clientId: w.a, createdById: w.second.userId, totalAmount: 777.43 } as never });
      await allowOffice(w.admin);
      await db.caseLawyer.deleteMany({ where: { caseId: { in: [plain, secret] }, lawyerId: w.admin.lawyerId } });
      process.env.OFFICE_EXPENSE_VIEW_SCOPE_ENABLED = 'true';
      try {
        const [one, two] = [await del(w.admin, `/cases/${plain}`), await del(w.admin, `/cases/${secret}`)];
        expect([one.status, one.body.code]).toEqual([403, DENIED]);
        expect([two.status, two.body]).toEqual([one.status, one.body]);
      } finally {
        delete process.env.OFFICE_EXPENSE_VIEW_SCOPE_ENABLED;
      }
      expect((await del(w.admin, `/cases/${plain}`)).status).toBe(200);
    });
  });

  it.each([
    ['ödenmiş haciz masrafı', async (caseId: string) => {
      await db.precautionaryOrder.create({ data: { tenantId: w.tenantId, caseId, courtName: 'Sentetik', decisionDate: new Date(), securedAmount: 1, costs: { create: [{ tenantId: w.tenantId, costType: 'HARC', amount: 777.43, isPaid: true }] } } });
    }],
    ['yatırılmış teminat', async (caseId: string) => {
      await db.precautionaryOrder.create({ data: { tenantId: w.tenantId, caseId, courtName: 'Sentetik', decisionDate: new Date(), securedAmount: 1, securityDepositAmount: 777.43, securityDepositPaidAt: new Date() } });
    }],
    ['yevmiye kaydı', async (caseId: string) => {
      await db.accountingJournalEntry.create({ data: { tenantId: w.tenantId, caseId, entryType: 'ACCOUNTING_JOURNAL_MANUAL_ADJUSTMENT', sourceType: 'ACCOUNTING_JOURNAL_ENTRY', sourceId: caseId, sourceAction: 'RECORD', idempotencyKey: `sil-${caseId}` } as never });
    }],
    ['ekstre başlığı', async (caseId: string) => {
      await db.clientStatement.create({ data: { tenantId: w.tenantId, clientId: w.a, caseId, periodStart: new Date(), periodEnd: new Date(), openingBalance: 777.43, closingBalance: 777.43, generatedById: w.admin.userId } as never });
    }],
    ['haricî dosyadan alınan para', async (caseId: string) => {
      const debtor = await db.debtor.create({ data: { tenantId: w.tenantId, name: `Sentetik ${caseId}`, type: 'INDIVIDUAL' } as never });
      const link = await db.caseDebtor.create({ data: { caseId, debtorId: debtor.id } as never });
      await db.externalCase.create({ data: { tenantId: w.tenantId, caseDebtorId: link.id, externalOffice: 'Sentetik Daire', externalCaseNo: `H-${caseId}`, counterpartyName: 'Sentetik', claimAmount: 900, receivedAmount: 777.43 } as never });
    }],
  ] as const)('%s dosyayı silinmez yapar', async (_name, seed) => {
    const caseId = await newCase([w.a]);
    await seed(caseId);
    await allowOffice(w.admin);
    const refused = await del(w.admin, `/cases/${caseId}`);
    expect([refused.status, refused.body.code, await exists(caseId)]).toEqual([409, 'CASE_DELETE_FINANCIAL_ACTIVITY', true]);
  });

  it('sahibi bekleyen gider: büronun bütün müvekkillerine izinli kişi reddin nedenini görür; dosya ve gider kalır', async () => {
    const caseId = await newCase([w.a]);
    await unowned(caseId);
    await allowOffice(w.admin);
    const refused = await del(w.admin, `/cases/${caseId}`);
    expect([refused.status, refused.body.code]).toEqual([409, 'CASE_DELETE_FINANCIAL_ACTIVITY']);
    expect(refused.body.message).toContain('1 sahibi bekleyen gider');
    expect([await exists(caseId), await db.unownedExpense.count({ where: { caseId } })]).toEqual([true, 1]);
  });

  describe('dosyanın kayıtları', () => {
    const RECORDS = {
      '/case-instruments': (caseId: string) => db.caseInstrument.create({ data: { tenantId: w.tenantId, caseId, instrumentType: 'SENET', serialNo: 'S-1', issueDate: new Date(), amount: 777.43 } }),
      '/case-judgments': (caseId: string) => db.caseJudgment.create({ data: { tenantId: w.tenantId, caseId, courtName: 'Sentetik', decisionDate: new Date(), judgmentAmount: 777.43 } as never }),
      '/case-leases': (caseId: string) => db.caseLease.create({ data: { tenantId: w.tenantId, caseId, propertyType: 'KONUT', propertyAddress: 'Sentetik', startDate: new Date(), monthlyRent: 777.43 } as never }),
      '/case-collaterals': (caseId: string) => db.caseCollateral.create({ data: { tenantId: w.tenantId, caseId, collateralType: 'IPOTEK', description: 'Sentetik', collateralAmount: 777.43 } as never }),
      '/precautionary-orders': (caseId: string) => db.precautionaryOrder.create({ data: { tenantId: w.tenantId, caseId, courtName: 'Sentetik', decisionDate: new Date(), securedAmount: 1 } }),
      '/precautionary-orders/costs': async (caseId: string) => (await db.precautionaryOrder.create({
        data: { tenantId: w.tenantId, caseId, courtName: 'Sentetik', decisionDate: new Date(), securedAmount: 1, costs: { create: [{ tenantId: w.tenantId, costType: 'HARC', amount: 777.43 }] } }, include: { costs: true },
      })).costs[0],
    } as Record<string, (caseId: string) => Promise<{ id: string }>>;

    it.each(Object.keys(RECORDS))('%s: izinsize hareketten bağımsız aynı ret; izinliye hareketsiz dosyada silinir, hareketlide silinmez', async (path) => {
      const [empty, moved] = [await newCase([w.a, w.b]), await newCase([w.a, w.b])];
      const [first, second] = [await RECORDS[path](empty), await RECORDS[path](moved)];
      await advance(moved, w.b);
      await w.allow(w.partner, w.a);
      const [one, two] = [await del(w.partner, `${path}/${first.id}`), await del(w.partner, `${path}/${second.id}`)];
      expect([one.status, one.body.code]).toEqual([403, DENIED]);
      expect([two.status, two.body]).toEqual([one.status, one.body]);
      await w.allow(w.partner, w.b);
      expect((await del(w.partner, `${path}/${first.id}`)).status).toBe(200);
      const refused = await del(w.partner, `${path}/${second.id}`);
      expect([refused.status, refused.body.code]).toEqual([409, 'CASE_RECORD_DELETE_FINANCIAL_MOVEMENT']);
      expect(refused.body.message).toMatch(/kalıcı olarak silinemez\. \S/);
      expect((await del(w.partner, `${path}/${first.id}`)).status).toBe(404);
    });

    it.each(Object.keys(RECORDS))('%s: yalnız dosyanın müvekkiline izinli kişi siler; görünen hareket ve gizli gider aynı reddi verir', async (path) => {
      const [plain, moved, secret] = [await newCase([w.a]), await newCase([w.a]), await newCase([w.a])];
      const [first, second, third] = [await RECORDS[path](plain), await RECORDS[path](moved), await RECORDS[path](secret)];
      await advance(moved, w.a);
      await unowned(secret);
      await w.allow(w.partner, w.a);
      expect((await del(w.partner, `${path}/${first.id}`)).status).toBe(200);
      const [one, two] = [await del(w.partner, `${path}/${second.id}`), await del(w.partner, `${path}/${third.id}`)];
      expect([one.status, one.body.code]).toEqual([409, 'CASE_RECORD_DELETE_RESTRICTED']);
      expect([two.status, two.body]).toEqual([one.status, one.body]);
      expect(two.body.message).not.toMatch(/777|sahibi|gider/i);
      await allowOffice(w.partner);
      expect((await del(w.partner, `${path}/${third.id}`)).body.code).toBe('CASE_RECORD_DELETE_FINANCIAL_MOVEMENT');
    });

    it('dosya kalemi (Due): silme isteği de onaylanan silme de aynı kapıdan geçer', async () => {
      const [empty, moved] = [await newCase([w.a, w.b]), await newCase([w.a, w.b])];
      const due = (caseId: string) => db.due.create({ data: { caseId, type: 'NAFAKA', amount: 777.43, dueDate: new Date(), description: 'Sentetik' } as never });
      const [first, second] = [await due(empty), await due(moved)];
      await advance(moved, w.b);
      const send = (caseId: string, id: string) => del(w.partner, `/cases/${caseId}/dues/${id}`);
      const [one, two] = [await send(empty, first.id), await send(moved, second.id)];
      expect([one.status, one.body.code]).toEqual([403, DENIED]);
      expect([two.status, two.body]).toEqual([one.status, one.body]);
      for (const who of [w.partner, w.second]) for (const clientId of [w.a, w.b]) await w.allow(who, clientId);
      await w.appoint(w.admin, w.second); // soru 51-B: mali onay ikinci mali yetkili ister
      expect((await send(moved, second.id)).body.code).toBe('CASE_RECORD_DELETE_FINANCIAL_MOVEMENT');
      const pending = await send(empty, first.id);
      expect([pending.status, pending.body.approvalRequired, pending.body.code, pending.body.message]).toEqual([202, true, undefined, expect.any(String)]);
      // Talepten sonra para girdi: onay kalemi silemez.
      await advance(empty, w.a);
      const approved = await w.post(w.second, `/office-approvals/${pending.body.approvalRequestId}/approve`, {});
      expect([approved.status, approved.body.code]).toEqual([409, 'CASE_RECORD_DELETE_FINANCIAL_MOVEMENT']);
      expect(await db.due.count({ where: { id: { in: [first.id, second.id] } } })).toBe(2);
    });

    it('takipte istenen masrafı olan haciz kararı silinmez: alacak kalemi sahipsiz kalmaz', async () => {
      const caseId = await newCase([w.a]);
      await allowOffice(w.partner);
      const order = await db.precautionaryOrder.create({ data: { tenantId: w.tenantId, caseId, courtName: 'Sentetik', decisionDate: new Date(), securedAmount: 1, costs: { create: [{ tenantId: w.tenantId, costType: 'HARC', amount: 777.43, claimItemId: 'sentetik-kalem' }] } } });
      const refused = await del(w.partner, `/precautionary-orders/${order.id}`);
      expect([refused.status, refused.body.code, await db.precautionaryCost.count({ where: { precautionaryOrderId: order.id } })]).toEqual([409, 'PRECAUTIONARY_ORDER_HAS_CLAIMED_COST', 1]);
    });
  });

  it('yarış: silme denetimiyle aynı anda yazılan avans ya silmeyi durdurur ya da silinen dosyaya yazılamaz', async () => {
    await allowOffice(w.admin);
    for (let round = 0; round < 8; round++) {
      const caseId = await newCase([w.a]);
      const [removed] = await Promise.all([del(w.admin, `/cases/${caseId}`), advance(caseId, w.a).then(() => 'yazildi', () => 'yazilamadi')]);
      const [caseLeft, moneyLeft] = [await exists(caseId), await db.caseBalance.count({ where: { caseId } })];
      expect([200, 409]).toContain(removed.status);
      expect(caseLeft).toBe(removed.status === 409);
      if (moneyLeft) expect(caseLeft).toBe(true);
    }
  });

  it('müvekkil silme yalnız pasife alır: masrafı, avansı ve ekstresi yerinde kalır', async () => {
    const count = async () => [await db.expenseRequest.count({ where: { clientId: w.b } }), await db.balanceLedgerOwner.count({ where: { clientId: w.b } }), await db.clientStatement.count({ where: { clientId: w.b } })];
    const before = await count();
    expect((await del(w.admin, `/clients/${w.b}`)).status).toBe(200);
    expect([await count(), (await db.client.findUniqueOrThrow({ where: { id: w.b } })).isActive]).toEqual([before, false]);
  });
});

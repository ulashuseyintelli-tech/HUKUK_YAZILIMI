// Belge modülleri grafiği pdf-poppler'a uzanabilir; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { buildScopeApp, scopeHttp } from '../../../../test/p3-scope-world';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import {
  cleanupRemainingWorld, createRemainingWorld, D, offsetDto, RemainingWorld, remainingFootprint,
} from '../../expense-request/__tests__/expense-remaining-world.fixture';
import { ClientSettlementModule } from '../client-settlement.module';

/**
 * Mahsubun masraf ayağı kuralları — gerçek HTTP (ClientSettlementModule) + tek kullanımlık PostgreSQL.
 *
 *  - F07 R03 K8: mahsup yalnız dağıtım onayı verilmiş masrafa uygulanır (masraf iadesindeki ölçüt). Onaysız talep ayrı
 *    kodla 409 alır ve iz bırakmaz; seçici aynı süzgeci uygular; kayıtlı mahsuba, tekrar yanıtına ve iptaline dokunulmaz.
 *
 * Bütün kayıtlar sentetiktir. Yarış davranışı ayrı ölçülür: expense-payment-remaining-race.db-gated.integration.spec.ts.
 */
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Client offset expense rules require TEST_DATABASE_URL in CI.');
const describeDb = url ? describe : describe.skip;

describeDb('Mahsubun masraf ayağı kuralları (gerçek HTTP + tek kullanımlık PostgreSQL)', () => {
  jest.setTimeout(300_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: RemainingWorld;
  const http = scopeHttp(() => app);

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [ClientSettlementModule]);
  });
  beforeEach(async () => {
    w = await createRemainingWorld(db);
  });
  afterEach(async () => {
    await cleanupRemainingWorld(db, w);
  });
  afterAll(async () => {
    await app?.close();
    await db.$disconnect();
  });

  type Approval = 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED';
  const setRequest = (data: { expenseApprovalStatus?: Approval; status?: string }) =>
    db.expenseRequest.update({ where: { id: w.expenseRequestId }, data: data as never });
  const apply = (amount: number, key: string, actor = w.adminId) => http.post(actor, '/client-offsets', offsetDto(w, amount, key));
  const preview = (amount: number, actor = w.adminId) => {
    const { idempotencyKey: _anahtar, ...legs } = offsetDto(w, amount, 'onizleme');
    return http.post(actor, '/client-offsets/preview', legs);
  };
  const reverse = (offsetId: string, key: string) =>
    http.post(w.adminId, `/client-offsets/${offsetId}/reverse`, { reason: 'Sentetik mahsup iptali', idempotencyKey: `${key}-${w.suffix}` });
  const eligibility = async () => (await http.get(w.adminId, `/client-offsets/client/${w.clientId}/eligibility`)).body;
  /** Büronun bütün mali izleri + denetim kaydı sayısı (ret "iz bırakmaz" ölçümü). */
  const trace = async () => ({ ...(await remainingFootprint(db, w)), auditLog: await db.auditLog.count({ where: { tenantId: w.tenantId } }) });
  const ids = (rows: Array<{ expenseRequestId: string }> | undefined) => (rows ?? []).map((r) => r.expenseRequestId).sort();
  /** Aynı müvekkil + dosyada ek masraf talebi. */
  const addRequest = async (data: { expenseApprovalStatus?: Approval; status?: string; total?: number; currency?: 'TRY' | 'USD' }) =>
    (
      await db.expenseRequest.create({
        data: {
          tenantId: w.tenantId, caseId: w.caseId, clientId: w.clientId, createdById: w.adminId, totalAmount: D(data.total ?? 250), paidTotal: D(0),
          currency: data.currency ?? 'TRY', status: (data.status ?? 'SENT') as never, expenseApprovalStatus: data.expenseApprovalStatus ?? 'APPROVED',
        } as never,
      })
    ).id;

  describe('F07 R03 K8 — yalnız dağıtım onayı verilmiş masraf', () => {
    const CASES: Array<[Approval, RegExp]> = [
      ['PENDING_APPROVAL', /dağıtım kararını onaylatın/],
      ['REJECTED', /reddedildi/],
    ];

    it.each(CASES)('%s: önizleme ve uygulama ayrı kodla 409 alır, iz bırakmaz (mahsup, fiş, denetim kaydı, kalan değişmez)', async (approval, reason) => {
      await setRequest({ expenseApprovalStatus: approval });
      const before = await trace();

      for (const res of [await preview(400), await apply(400, 'onaysiz')]) {
        expect([res.status, res.body.code]).toEqual([409, 'OFFSET_EXPENSE_NOT_APPROVED']);
        expect(res.body.message).toMatch(reason);
      }
      expect(await trace()).toEqual(before);
      expect(before.offsets).toEqual([]);
    });

    it('onay sonradan verilince reddedilen isteğin AYNI anahtarı kabul edilir (ret anahtarı tüketmez)', async () => {
      await setRequest({ expenseApprovalStatus: 'PENDING_APPROVAL' });
      expect((await apply(400, 'sonradan')).status).toBe(409);

      await setRequest({ expenseApprovalStatus: 'APPROVED' });
      const accepted = await apply(400, 'sonradan');
      expect([accepted.status, accepted.body.created]).toEqual([201, true]);
      expect((await trace()).offsets).toEqual(['APPLY:400.00']);
    });

    it('seçici aynı süzgeci uygular: yalnız onaylı talep listelenir; onaysızlar nedenleriyle ayrı bildirilir ve seçici ile uygulama aynı sonucu verir', async () => {
      const pending = await addRequest({ expenseApprovalStatus: 'PENDING_APPROVAL' });
      const rejected = await addRequest({ expenseApprovalStatus: 'REJECTED' });
      const before = await trace();

      const body = await eligibility();
      expect(ids(body.eligibleExpenseRequests)).toEqual([w.expenseRequestId]);
      expect(ids(body.offsetBlockedExpenseRequests)).toEqual([pending, rejected].sort());
      for (const row of body.offsetBlockedExpenseRequests) {
        expect([row.blockedCode, row.unpaidAmount, row.expenseCaseId]).toEqual(['OFFSET_EXPENSE_NOT_APPROVED', '250', w.caseId]);
      }

      // Seçicideki her talep önizlemede kabul, dışındaki her talep aynı kodla ret alır.
      for (const [requestId, status, code] of [
        [w.expenseRequestId, 201, undefined], [pending, 409, 'OFFSET_EXPENSE_NOT_APPROVED'], [rejected, 409, 'OFFSET_EXPENSE_NOT_APPROVED'],
      ] as Array<[string, number, string | undefined]>) {
        const { idempotencyKey: _anahtar, ...legs } = offsetDto(w, 100, 'eslesme');
        const res = await http.post(w.adminId, '/client-offsets/preview', { ...legs, expenseRequestId: requestId });
        expect([requestId, res.status, res.body.code]).toEqual([requestId, status, code]);
      }
      expect(await trace()).toEqual(before);
    });

    it('kalanı olmayan ya da başka para birimindeki onaysız talep "kapalı" listesinde de yer almaz', async () => {
      const usd = await addRequest({ expenseApprovalStatus: 'PENDING_APPROVAL', currency: 'USD' });
      const zero = await addRequest({ expenseApprovalStatus: 'PENDING_APPROVAL', total: 0 });
      const body = await eligibility();
      const listed = [...ids(body.eligibleExpenseRequests), ...ids(body.offsetBlockedExpenseRequests)];
      expect(listed).toEqual([w.expenseRequestId]);
      expect(listed).not.toContain(usd);
      expect(listed).not.toContain(zero);
    });

    it('mevcut etkin mahsuba dokunulmaz: onaysız talebe eskiden uygulanmış mahsup listede ve kalan hesabında kalır; tekrarı ve iptali çalışır, yeni mahsup reddedilir', async () => {
      const first = await apply(400, 'eski');
      expect(first.status).toBe(201);
      // Kuraldan önceki satır: talep onaysızken uygulanmış mahsup.
      await setRequest({ expenseApprovalStatus: 'PENDING_APPROVAL' });
      const recorded = await trace();

      const blocked = (await eligibility()).offsetBlockedExpenseRequests as Array<{ expenseRequestId: string; unpaidAmount: string }>;
      expect(blocked.map((r) => [r.expenseRequestId, r.unpaidAmount])).toEqual([[w.expenseRequestId, '600']]);
      const list = await http.get(w.adminId, `/client-offsets/client/${w.clientId}`);
      expect((list.body as Array<{ id: string }>).map((r) => r.id)).toEqual([first.body.offsetId]);

      // Aynı anahtarın tekrarı: ilk yanıt döner, yeni satır / fiş / denetim kaydı yok.
      const replay = await apply(400, 'eski');
      expect([replay.status, replay.body]).toEqual([201, { created: false, offsetId: first.body.offsetId, idempotentReplay: true }]);
      expect((await apply(100, 'yeni')).body.code).toBe('OFFSET_EXPENSE_NOT_APPROVED');
      expect(await trace()).toEqual(recorded);

      const undone = await reverse(first.body.offsetId, 'iptal');
      expect([undone.status, undone.body.created]).toEqual([201, true]);
      expect((await trace()).offsets.sort()).toEqual(['APPLY:400.00', 'REVERSAL:400.00']);
    });

    it('büro ayrımı: başka büronun yöneticisi bu talebin onay durumunu öğrenemez (bugünkü 400 yanıtı, onay kodu yok) ve satır yazılmaz', async () => {
      await setRequest({ expenseApprovalStatus: 'PENDING_APPROVAL' });
      await db.lawyer.create({ data: { tenantId: w.foreignTenantId, name: 'Synthetic', surname: 'Foreign', lawyerRank: 'PARTNER', userId: w.foreignAdminId } });
      const before = await trace();
      try {
        for (const res of [await preview(400, w.foreignAdminId), await apply(400, 'yabanci', w.foreignAdminId)]) {
          expect(res.status).toBe(400);
          expect(JSON.stringify(res.body)).not.toContain('OFFSET_EXPENSE');
        }
        expect(await trace()).toEqual(before);
        expect(await db.clientOffset.count({ where: { tenantId: w.foreignTenantId } })).toBe(0);
      } finally {
        await db.lawyer.deleteMany({ where: { tenantId: w.foreignTenantId } });
      }
    });

    it('dağıtım önerisinin masraf bilgi listesi mahsup süzgeciyle daralmaz: onay bekleyen ödenmemiş masraf bugünkü gibi aday olarak görünür', async () => {
      const pending = await addRequest({ expenseApprovalStatus: 'PENDING_APPROVAL' });
      const collectionId = (
        await db.collection.create({
          data: {
            tenantId: w.tenantId, caseId: w.caseId, idempotencyKey: `oneri-${w.suffix}`, amount: D(300), currency: 'TRY', type: 'TAHSILAT',
            channel: 'BANKA', sourceType: 'MANUAL', status: 'CONFIRMED', confirmedAt: new Date(), date: new Date(), createdById: w.adminId,
          } as never,
        })
      ).id;
      const dispositionId = (
        await db.collectionDisposition.create({
          data: {
            tenantId: w.tenantId, caseId: w.caseId, collectionId, caseClientId: w.caseClientId, beneficiaryScope: 'SINGLE_CASE_CLIENT',
            status: 'HELD_PENDING_DISTRIBUTION', totalAmount: D(300), currency: 'TRY', createdById: w.adminId,
          } as never,
        })
      ).id;

      const res = await http.post(w.adminId, `/collection-dispositions/${dispositionId}/distribution-recommendation`, {});
      expect(res.status).toBe(201);
      expect(ids(res.body.data.expenseModule.candidates)).toEqual([w.expenseRequestId, pending].sort());
    });
  });
});

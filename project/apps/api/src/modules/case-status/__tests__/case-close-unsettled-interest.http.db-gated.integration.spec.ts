// CaseModule grafiği pdf-poppler'a uzanır; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { accruing, INTEREST_FREE, seedClaimItem } from '../../../../test/interest-claim-seeds';
import { buildScopeApp, createScopeWorld, grantClientFinanceView, grantFinanceAuthority, scopeHttp, type ScopeWorld } from '../../../../test/p3-scope-world';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { CaseModule } from '../../case/case.module';
import { CollectionModule } from '../../collection/collection.module';
import { ActionHandlerService } from '../../icrabot/v28-engine/action-handler.service';
import { V28EngineModule } from '../../icrabot/v28-engine/v28-engine.module';
import { OfficeApprovalExecutorModule } from '../../office-approval/office-approval-executor.module';
import { CaseStatusModule } from '../case-status.module';

/**
 * Owner kararı 27.12.2026, soru 19-A — işlemiş faizi yazılmamış dosya: tahsilat bekler, faiz kalemini avukat ekler, elle kapatma avukat
 * onayı ister; ortak kalan ve hesap özeti de aynı denetime bağlıdır. Gerçek HTTP + gerçek faiz motoru + tek kullanımlık PostgreSQL.
 */
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('19-A requires disposable TEST_DATABASE_URL in CI.');
const describeDb = url ? describe : describe.skip;
const CODE = 'CASE_CLOSE_INTEREST_UNSETTLED';

describeDb('19-A — işlemiş faizi yazılmamış dosya onaysız kapatılmaz', () => {
  jest.setTimeout(300_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  let partner = '';
  const http = scopeHttp(() => app);
  const put = (body: object) => request(app.getHttpServer()).put(`/cases/${w.c.c1}`).set('x-test-user-id', w.u.resp).send(body);
  const previousScope = process.env.OFFICE_CLIENT_FINANCE_SCOPE;

  beforeAll(async () => {
    delete process.env.OFFICE_CLIENT_FINANCE_SCOPE; // mali izin kuralı açık
    db = new PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [CaseModule, CollectionModule, CaseStatusModule, OfficeApprovalExecutorModule, V28EngineModule]);
  });
  afterAll(async () => {
    if (previousScope === undefined) delete process.env.OFFICE_CLIENT_FINANCE_SCOPE;
    else process.env.OFFICE_CLIENT_FINANCE_SCOPE = previousScope;
    await app?.close();
    await db.$disconnect();
  });
  beforeEach(async () => {
    w = await createScopeWorld(db, 'k19');
    const client = await db.client.create({ data: { tenantId: w.tA, displayName: 'Sentetik Alacaklı', type: 'COMPANY' } as never });
    await db.case.update({ where: { id: w.c.c1 }, data: { clientId: client.id, currency: 'TRY', caseStatus: 'DERDEST' } });
    await db.caseLawyer.create({ data: { caseId: w.c.c1, lawyerId: w.lawyer.resp } });
    const debtor = await db.debtor.create({ data: { tenantId: w.tA, type: 'INDIVIDUAL', name: 'Sentetik Borçlu' } as never });
    await db.caseDebtor.create({ data: { caseId: w.c.c1, debtorId: debtor.id, role: 'ASIL_BORCLU' } });
    partner = (await db.user.create({ data: { tenantId: w.tA, email: `k19-${w.suffix}@example.test`, name: 'partner', surname: 'K19', role: 'USER' } })).id;
    await db.lawyer.create({ data: { tenantId: w.tA, userId: partner, name: 'Av', surname: 'Ortak', isActive: true, lawyerRank: 'PARTNER', tckn: '10000000146' } });
    await db.lawyer.update({ where: { id: w.lawyer.resp }, data: { tckn: '20000000046' } });
    // Soru 61-A + 51-B: mali işlemi görme izni olan kişi yapar; mali kapanışı büronun atadığı ikinci mali yetkili onaylar.
    await grantClientFinanceView(db, w.tA, client.id, [w.u.resp, partner]);
    await grantFinanceAuthority(db, w.tA, w.u.resp, partner);
  });

  const item = (type: string, amount: number, extra: Record<string, unknown> = {}) => seedClaimItem(db, { tenantId: w.tA, caseId: w.c.c1 }, type, amount, extra);
  const change = (status: string) => http.post(w.u.resp, `/case-status/${w.c.c1}/change`, { status });
  const current = () => db.case.findUniqueOrThrow({ where: { id: w.c.c1 }, select: { caseStatus: true, status: true } });
  const collect = async (amount = 777.43) => {
    const res = await http.post(w.u.resp, `/cases/${w.c.c1}/collections`, {
      idempotencyKey: `k19-${randomUUID()}`, amount, currency: 'TRY', type: 'TAHSILAT', channel: 'BANKA', date: '2026-10-01',
    });
    expect([res.status, res.body.message]).toEqual([201, undefined]);
    return res.body.id as string;
  };

  it.each(['SULH', 'FERAGAT', 'AZIL'])('%s: statü değişmez, avukat onayına gider; onaylanınca uygulanır', async (status) => {
    await item('PRINCIPAL', 10_000, accruing('2026-09-01'));
    const res = await change(status);
    expect([res.status, res.body.outcome, res.body.actionCode, res.body.reasonCode, res.body.approval?.status]).toEqual([
      201, 'APPROVAL_REQUIRED', 'FINANCIAL_CASE_CLOSE', CODE, 'PENDING_APPROVAL',
    ]);
    expect(res.body.message).toMatch(/işlemiş faiz alacak kalemi olarak yazılmamış/);
    expect((await current()).caseStatus).toBe('DERDEST');
    const approved = await http.post(partner, `/office-approvals/${res.body.approval.requestId}/approve`, {});
    expect(approved.status).toBe(201);
    expect((await current()).caseStatus).toBe(status);
  });

  it('reddedilen kapanış uygulanmaz', async () => {
    await item('PRINCIPAL', 10_000, accruing('2026-09-01'));
    const res = await change('SULH');
    expect((await http.post(partner, `/office-approvals/${res.body.approval.requestId}/reject`, { note: 'faiz yazılsın' })).status).toBe(201);
    expect((await current()).caseStatus).toBe('DERDEST');
  });

  it('mahsubu faiz nedeniyle bekleyen tahsilat varken faiz ölçümü değişse de kapanış onaya gider', async () => {
    const principal = await item('PRINCIPAL', 10_000, accruing('2026-09-01'));
    await collect();
    await db.claimItem.update({ where: { id: principal }, data: { ...INTEREST_FREE, interestTypeCode: null, interestRate: null, interestStartDate: null, interestStartDateProvenance: null } as never });
    expect((await change('SULH')).body.reasonCode).toBe(CODE);
  });

  it.each([
    ['faizsizliği kayıtlı', () => item('PRINCIPAL', 10_000, INTEREST_FREE)],
    ['işlemiş faizi kalemle karşılanan', async () => { await item('PRINCIPAL', 10_000, accruing('2026-09-01')); await item('INTEREST', 9_000, { sortOrder: 1 }); }],
    ['alacak kalemi olmayan', async () => undefined],
  ])('%s dosyada Sulh bugünkü gibi doğrudan uygulanır', async (_ad, seed) => {
    await seed();
    const res = await change('SULH');
    expect([res.status, res.body.outcome]).toEqual([201, undefined]);
    expect((await current()).caseStatus).toBe('SULH');
  });

  it.each(['CLOSED', 'ARCHIVED'])('eski durum alanı %s onayı atlatmaz: 409, hiçbir alan değişmez; faiz yazılınca kapanır', async (status) => {
    await item('PRINCIPAL', 10_000, accruing('2026-09-01'));
    const refused = await put({ status, notes: 'k19 not' });
    expect([refused.status, refused.body.code]).toEqual([409, CODE]);
    expect(await db.case.findUniqueOrThrow({ where: { id: w.c.c1 }, select: { status: true, notes: true } })).toEqual({ status: 'ACTIVE', notes: null });
    await item('INTEREST', 9_000, { sortOrder: 1 });
    expect((await put({ status })).status).toBe(200);
    expect((await current()).status).toBe(status);
  });

  it('arşive kaldırma da onayı atlatmaz; onaylı kapanıştan sonra ve faizi yazılmış dosyada arşivlenir', async () => {
    const archive = () => request(app.getHttpServer()).patch(`/cases/${w.c.c1}`).set('x-test-user-id', w.u.resp).send({ isArchived: true });
    const archived = async () => (await db.case.findUniqueOrThrow({ where: { id: w.c.c1 } })).isArchived;
    await item('PRINCIPAL', 10_000, accruing('2026-09-01'));
    const refused = await archive();
    expect([refused.status, refused.body.code, await archived()]).toEqual([409, CODE, false]);
    await db.case.update({ where: { id: w.c.c1 }, data: { caseStatus: 'SULH' } }); // onaylı yoldan kapanmış dosya
    expect([(await archive()).status, await archived()]).toEqual([200, true]);
  });

  // Eylemin sonucu dosyayı gören herkese açıktır (soru 61-A): faiz yazılmış olsa da olmasa da ret aynıdır.
  it('icrabot kapanış eylemi faiz durumundan bağımsız aynı reddi alır; onaylı kapanıştan sonra uygulanır', async () => {
    await item('PRINCIPAL', 10_000, accruing('2026-09-01'));
    const handler = (app.get(ActionHandlerService, { strict: false }) as any).handlers.get('update_case_status');
    const refused = () => expect(handler({ status: 'CLOSED' }, w.c.c1)).rejects.toMatchObject({ name: 'NonRetryableOutboxError', reasonCode: 'CASE_CLOSE_FINANCE_SCOPE_REVIEW' });
    await refused();
    await item('INTEREST', 9_000, { sortOrder: 1 });
    await refused();
    expect((await current()).status).toBe('ACTIVE');
    await db.case.update({ where: { id: w.c.c1 }, data: { caseStatus: 'SULH' } });
    await handler({ status: 'CLOSED' }, w.c.c1);
    expect((await current()).status).toBe('CLOSED');
  });

  // Soru 61-A × 19-A: mali izni eksik kişinin yanıtı ve onay talebinin oluşması dosyanın mali durumuna göre değişmez.
  describe('mali izni eksik kişi: yanıt tahsilat ve faiz durumundan bağımsızdır', () => {
    const REVIEW = 'CASE_CLOSE_FINANCE_SCOPE_REVIEW';
    const as = (method: 'put' | 'patch', body: object) => request(app.getHttpServer())[method](`/cases/${w.c.c1}`).set('x-test-user-id', w.u.link).send(body);
    const ACTS = {
      'arşive kaldırma': () => as('patch', { isArchived: true }),
      'eski durum alanı CLOSED': () => as('put', { status: 'CLOSED' }),
      'eski durum alanı ARCHIVED': () => as('put', { status: 'ARCHIVED' }),
      SULH: () => http.post(w.u.link, `/case-status/${w.c.c1}/change`, { status: 'SULH' }),
      FERAGAT: () => http.post(w.u.link, `/case-status/${w.c.c1}/change`, { status: 'FERAGAT' }),
      AZIL: () => http.post(w.u.link, `/case-status/${w.c.c1}/change`, { status: 'AZIL' }),
    };
    const STATES: Record<string, () => Promise<unknown>> = {
      'hiç kalem yok': async () => undefined,
      'faizi karşılanmış': async () => { await item('PRINCIPAL', 10_000, accruing('2026-09-01')); await item('INTEREST', 9_000, { sortOrder: 1 }); },
      'faizi yazılmamış': () => item('PRINCIPAL', 10_000, accruing('2026-09-01')),
      'faizi karşılanmış, bekleyen tahsilat var': async () => {
        await item('PRINCIPAL', 10_000, accruing('2026-09-01'));
        await collect();
        await item('INTEREST', 9_000, { sortOrder: 1 });
      },
    };
    const wipe = async () => {
      const where = { tenantId: w.tA };
      await db.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = 'replica'`);
        for (const table of ['OfficeApprovalRequest', 'LedgerEntry', 'Collection', 'ClaimItem']) await tx.$executeRawUnsafe(`DELETE FROM "${table}" WHERE "tenantId" = $1`, where.tenantId);
      });
    };

    it.each(Object.entries(ACTS))('%s', async (_ad, act) => {
      const seen: unknown[] = [];
      for (const seed of Object.values(STATES)) {
        await wipe();
        await seed();
        const res = await act();
        const requests = await db.officeApprovalRequest.findMany({ where: { tenantId: w.tA }, select: { id: true, actionCode: true, reason: true, status: true } });
        const text = JSON.stringify(res.body);
        expect(text).not.toMatch(/777|işlemiş faiz|bekleyen tahsilat/i);
        seen.push({
          status: res.status,
          body: requests.reduce((all, { id }) => all.split(id).join('TALEP'), text),
          requests: requests.map(({ id: _id, ...row }) => row),
          row: await db.case.findUniqueOrThrow({ where: { id: w.c.c1 }, select: { status: true, caseStatus: true, isArchived: true } }),
        });
      }
      expect(seen[0]).toMatchObject({ body: expect.stringContaining(REVIEW), row: { status: 'ACTIVE', caseStatus: 'DERDEST', isArchived: false } });
      for (const other of seen.slice(1)) expect(other).toEqual(seen[0]);
    });

    it('iki müvekkilden yalnız birine izin yetmez; kapanış ikinci mali yetkilinin onayıyla uygulanır ve onaylı dosya arşivlenir', async () => {
      const other = await db.client.create({ data: { tenantId: w.tA, displayName: 'Sentetik İkinci', type: 'COMPANY' } as never });
      await db.caseClient.create({ data: { caseId: w.c.c1, clientId: other.id, role: 'ALACAKLI' } as never });
      const res = await change('SULH'); // yalnız birinci müvekkile izinli kişi
      expect([res.status, res.body.outcome, res.body.reasonCode]).toEqual([201, 'APPROVAL_REQUIRED', REVIEW]);
      await grantClientFinanceView(db, w.tA, other.id, [partner]);
      expect((await http.post(partner, `/office-approvals/${res.body.approval.requestId}/approve`, {})).status).toBe(201);
      expect((await current()).caseStatus).toBe('SULH');
      expect((await as('patch', { isArchived: true })).status).toBe(200);
    });

    it('müvekkili yazılmamış dosyayı büronun bütün müvekkillerine izinli kişi eskisi gibi kapatır; izinsiz kişi onaya gider', async () => {
      await db.case.update({ where: { id: w.c.c1 }, data: { clientId: null } });
      const hidden = await ACTS.SULH();
      expect(hidden.body.reasonCode).toBe(REVIEW);
      await wipe();
      const { clientId } = await db.client.findFirstOrThrow({ where: { tenantId: w.tA }, select: { id: true } }).then(({ id }) => ({ clientId: id }));
      await db.case.updateMany({ where: { tenantId: w.tA, id: { not: w.c.c1 } }, data: { clientId } });
      expect((await change('SULH')).body.success).toBe(true);
    });

    it('statü değişikliğinin yanıtı izinsiz kişiye risk puanı vermez', async () => {
      await db.case.update({ where: { id: w.c.c1 }, data: { riskScore: 77 } });
      const hidden = await http.post(w.u.link, `/case-status/${w.c.c1}/change`, { status: 'ISLEMDE' });
      expect(hidden.body.data).toMatchObject({ caseStatus: 'ISLEMDE', riskScore: null, recoveryHidden: true });
      expect((await change('DERDEST')).body.data.riskScore).toBe(77);
    });
  });

  describe('ortak kalan ve hesap özeti aynı denetime bağlıdır', () => {
    const screens = async () => {
      const liability = await http.get(w.u.resp, `/cases/${w.c.c1}/claim-liability`);
      const summary = await http.get(w.u.resp, `/cases/${w.c.c1}/calculation-summary?calculationDate=2026-10-01`);
      expect([liability.status, summary.status]).toEqual([200, 200]);
      return { liability: liability.body, summary: summary.body };
    };

    it('ayrım doğrulanamıyorsa tahsil edilen ve kalan verilmez, neden yazılır; seçim bilgisi kalır', async () => {
      const principal = await item('PRINCIPAL', 10_000, INTEREST_FREE);
      await collect();
      const before = await screens();
      expect(before.liability.kalemler[0]).toMatchObject({ tahsilEdilen: 777.43, ortakKalan: 9222.57 });
      expect(before.summary).toMatchObject({ tahsilatAyrimiDogrulandi: true, kalanBorc: expect.any(Number) });

      // Ödeme anaparaya yazıldıktan sonra kalemin faizli olduğu anlaşılır: ayrım artık yanlıştır.
      await db.claimItem.update({ where: { id: principal }, data: { noInterestReason: null, noInterestConfirmedById: null, noInterestConfirmedAt: null, ...accruing('2026-09-01') } as never });
      const after = await screens();
      expect(after.liability).toMatchObject({ mahsupDogrulanamadi: true, dosyaKalani: [], mahsupNotu: expect.stringMatching(/ayrımı doğrulanamadı/) });
      expect(after.liability.kalemler[0]).toMatchObject({ claimItemId: principal, tutar: 10_000, tahsilEdilen: null, ortakKalan: null, atifsizMahsup: null });
      expect(JSON.stringify(after.liability)).not.toMatch(/777\.43|9222\.57/);
      expect(after.summary).toMatchObject({ tahsilatAyrimiDogrulandi: false, kalanBorc: null, kalanAnapara: null, toplamTahsilat: 777.43 });
    });
  });
});

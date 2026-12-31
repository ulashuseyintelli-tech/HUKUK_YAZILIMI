// CaseModule grafiği `pdf-poppler`'ı yükler; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('pdf-poppler is stubbed in unit tests'); } }));

import { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { grantClientFinance } from '../../../../test/finance-access';
import { accruing, INTEREST_FREE, seedClaimItem } from '../../../../test/interest-claim-seeds';
import { buildScopeApp, createScopeWorld, scopeHttp, type ScopeWorld } from '../../../../test/p3-scope-world';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { CaseModule } from '../../case/case.module';
import { CollectionModule } from '../collection.module';

/**
 * S22-A (TBK 100-101-102): birden çok asıl alacakta tahsilatın deftere dağılımı ile motorun kalan borcu aynı sırayı uygular. Gerçek HTTP +
 * gerçek faiz motoru + tek kullanımlık PostgreSQL; bütün kayıtlar sentetiktir. %36,5 sabit faizde 20.000 anapara günde 20,00 faiz üretir.
 */
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('S22 requires disposable TEST_DATABASE_URL in CI.');

(url ? describe : describe.skip)('S22-A — ödeme borçlar arasında kanuni sırayla dağılır', () => {
  jest.setTimeout(300_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  let payer: { caseDebtorId: string; debtorId: string };
  const http = scopeHttp(() => app);
  const [FIRST, SECOND, THIRD, PAID] = ['2026-07-03', '2026-08-02', '2026-09-01', '2026-10-01'];

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [CaseModule, CollectionModule]);
  });
  afterAll(async () => {
    await app?.close();
    await db.$disconnect();
  });
  beforeEach(async () => {
    w = await createScopeWorld(db, 's22');
    const client = await db.client.create({ data: { tenantId: w.tA, displayName: 'Sentetik Alacaklı', type: 'COMPANY' } as never });
    await db.case.update({ where: { id: w.c.c1 }, data: { clientId: client.id, currency: 'TRY', caseStatus: 'DERDEST', caseDate: new Date(`${FIRST}T00:00:00Z`) } });
    await grantClientFinance(db, w.tA, w.u.resp, client.id);
    await db.caseLawyer.create({ data: { caseId: w.c.c1, lawyerId: w.lawyer.resp } });
    const debtor = await db.debtor.create({ data: { tenantId: w.tA, type: 'INDIVIDUAL', name: 'Sentetik Borçlu' } as never });
    payer = { debtorId: debtor.id, caseDebtorId: (await db.caseDebtor.create({ data: { caseId: w.c.c1, debtorId: debtor.id, role: 'ASIL_BORCLU' } })).id };
  });

  const item = (itemType: string, amount: number, extra: Record<string, unknown> = {}) => seedClaimItem(db, { tenantId: w.tA, caseId: w.c.c1 }, itemType, amount, extra);
  const debt = (due: string, extra: Record<string, unknown> = {}) => item('PRINCIPAL', 20_000, { ...accruing(due), dueDate: new Date(`${due}T00:00:00Z`), ...extra });
  /** Üç kez 20.000 TL; ödeme gününde işleyen faiz 1.800 + 1.200 + 600. */
  const threeDebts = async () => {
    // Kayıt sırası vade sırasının tersidir: dağılımı kayıt sırası belirleseydi test düşerdi
    const third = await debt(THIRD, { sortOrder: 0 });
    const second = await debt(SECOND, { sortOrder: 1 });
    const first = await debt(FIRST, { sortOrder: 2 });
    return { first, second, third, interest: await item('POST_INTEREST', 3600, { sortOrder: 3 }) };
  };
  const collect = (extra: Record<string, unknown> = {}) => http.post(w.u.resp, `/cases/${w.c.c1}/collections`, {
    idempotencyKey: `s22-${randomUUID()}`, amount: 25_777.43, currency: 'TRY', type: 'TAHSILAT', channel: 'BANKA', date: PAID, ...extra,
  });
  const collected = async (extra: Record<string, unknown> = {}): Promise<string> => {
    const res = await collect(extra);
    expect([res.status, res.body.message]).toEqual([201, undefined]);
    return res.body.id;
  };
  const shares = async (collectionId: string) => Object.fromEntries((await db.ledgerAllocation.findMany({ where: { ledgerEntry: { collectionId, entryType: 'PAYMENT' } } }))
    .map((row) => [row.claimItemId, Number(row.amount)]));
  const hold = async (collectionId: string) => {
    const row = await db.collectionAllocationHold.findUnique({ where: { collectionId } });
    return row && [row.status, (row.metadata as any)?.details?.basis];
  };
  const cover = async () => {
    const res = await http.get(w.u.resp, `/collections/cover/${w.c.c1}?asOfDate=${PAID}`);
    expect(res.status).toBe(200);
    return res.body;
  };
  const preview = (extra: Record<string, unknown> = {}) => http.post(w.u.resp, `/cases/${w.c.c1}/payment-preview`, { amount: 25_777.43, paymentDate: PAID, currency: 'TRY', ...extra });

  it('vadesi önce gelen alacak faiziyle kapanır, sonra sıradaki; defter ile motor uyuşur ve sonraki ödeme de geçer', async () => {
    const { first, second, interest } = await threeDebts();
    const id = await collected();
    expect(await shares(id)).toEqual({ [interest]: 3000, [first]: 20_000, [second]: 2777.43 });
    expect((await cover()).allocationVerified).toBe(true);
    // 10 gün: ikinci alacağın kalan 17.222,57 anaparası 172,23; üçüncünün 200,00 faizi işler
    await item('POST_INTEREST', 372.23, { sortOrder: 4 });
    const later = await collected({ amount: 1000, date: '2026-10-11' });
    expect(await hold(later)).toBeNull();
    const next = await shares(later);
    expect(next[second]).toBe(827.77);
    expect((await cover()).allocationVerified).toBe(true);
  });

  it('vadesi aynı olan alacaklara ödeme kalan borçları oranında dağılır', async () => {
    const small = await item('PRINCIPAL', 10_000, { ...INTEREST_FREE, dueDate: new Date(`${FIRST}T00:00:00Z`) });
    const large = await item('PRINCIPAL', 30_000, { ...INTEREST_FREE, dueDate: new Date(`${FIRST}T00:00:00Z`) });
    expect(await shares(await collected({ amount: 777.43 }))).toEqual({ [small]: 194.36, [large]: 583.07 });
  });

  describe('TBK 101 — borçlunun bildirimi ve makbuz', () => {
    const notice = (claimItemId: string, noticeDate = PAID) => ({ debtDesignation: { claimItemId, basis: 'DEBTOR_NOTICE', noticeDate } });

    it('geçerli bildirim seçilen alacağı öne alır; faiz önceliği korunur, motor aynı ayrımı görür', async () => {
      const { first, third, interest } = await threeDebts();
      const id = await collected(notice(third));
      expect(await shares(id)).toEqual({ [interest]: 2400, [third]: 20_000, [first]: 3377.43 });
      expect((await cover()).allocationVerified).toBe(true);
      const row = await db.collection.findUniqueOrThrow({ where: { id } });
      expect([row.designatedClaimItemId, row.designationBasis, row.designationNoticeDate?.toISOString().slice(0, 10)]).toEqual([third, 'DEBTOR_NOTICE', PAID]);
      const audit = await db.auditLog.findFirstOrThrow({ where: { entityId: id, action: 'COLLECTION_CREATE' } });
      expect(audit.metadata).toMatchObject({ designatedClaimItemId: third, designationBasis: 'DEBTOR_NOTICE' });
    });

    it('makbuz, numarası varsa ve borçlu derhâl itiraz etmediyse geçerlidir', async () => {
      const { second, first, interest } = await threeDebts();
      const id = await collected({ receiptNo: 'SNT-7', debtDesignation: { claimItemId: second, basis: 'RECEIPT', noImmediateObjection: true } });
      expect(await shares(id)).toEqual({ [interest]: 3000, [second]: 20_000, [first]: 2777.43 });
    });

    it('makbuza dayanan seçimde makbuz numarası sonradan silinemez, düzeltilebilir; seçimsiz tahsilatta silinebilir', async () => {
      const { second } = await threeDebts();
      const id = await collected({ receiptNo: 'SNT-7', debtDesignation: { claimItemId: second, basis: 'RECEIPT', noImmediateObjection: true } });
      const routes = [
        (row: string, body: object) => request(app.getHttpServer()).patch(`/cases/${w.c.c1}/collections/${row}`).set('x-test-user-id', w.u.resp).send(body),
        (row: string, body: object) => request(app.getHttpServer()).put(`/collections/${row}`).set('x-test-user-id', w.u.resp).send(body),
      ];
      const receipt = async (row: string) => (await db.collection.findUniqueOrThrow({ where: { id: row } })).receiptNo;
      for (const [index, send] of routes.entries()) {
        for (const receiptNo of ['', '   ', null]) {
          const res = await send(id, { receiptNo, notes: 'Sentetik not' });
          expect([res.status, res.body.code]).toEqual([400, 'DEBT_DESIGNATION_INVALID']);
        }
        const before = await receipt(id);
        expect((await send(id, { notes: `Sentetik not ${index}` })).status).toBe(200);
        expect(await receipt(id)).toBe(before);
        expect((await send(id, { receiptNo: `SNT-8${index}` })).status).toBe(200);
        expect(await receipt(id)).toBe(`SNT-8${index}`);
      }
      const plain = await collected({ amount: 77.43, date: '2026-10-02', receiptNo: 'SNT-9' });
      expect((await routes[0](plain, { receiptNo: '' })).status).toBe(200);
      expect(await receipt(plain)).toBe('');
    });

    it('geçersiz seçim yok sayılmaz: istek durur, hiçbir kayıt oluşmaz', async () => {
      const { first, interest } = await threeDebts();
      const foreignCase = await db.case.create({ data: { tenantId: w.tA, fileNumber: `S22-${randomUUID().slice(0, 8)}`, type: 'GENERAL_EXECUTION', currency: 'TRY' } as never });
      const foreign = await seedClaimItem(db, { tenantId: w.tA, caseId: foreignCase.id }, 'PRINCIPAL', 500, INTEREST_FREE);
      const cases = [
        notice(first, '2026-10-02'), notice(first, '2026-02-30'), notice(interest), notice(foreign), notice('olmayan'),
        { debtDesignation: { claimItemId: first, basis: 'RECEIPT', noImmediateObjection: true } },
        { receiptNo: 'SNT-7', debtDesignation: { claimItemId: first, basis: 'RECEIPT' } },
        { debtDesignation: { claimItemId: first } },
      ];
      for (const extra of cases) {
        const res = await collect(extra);
        expect([res.status, res.body.code]).toEqual([400, 'DEBT_DESIGNATION_INVALID']);
      }
      const [a, b] = [await collect(notice(foreign)), await collect(notice('olmayan'))];
      expect(a.body.message).toBe(b.body.message);
      expect(await db.collection.count({ where: { caseId: w.c.c1 } })).toBe(0);
    });

    it('vadesi gelmiş alacak yokken güvence sırası bilinmez: mahsup bekletilir; bildirim varsa yapılır', async () => {
      const upcoming = (day: string) => item('PRINCIPAL', 5000, { ...INTEREST_FREE, dueDate: new Date(`${day}T00:00:00Z`) });
      const [near, far] = [await upcoming('2027-01-04'), await upcoming('2027-02-04')];
      const seen = await preview({ amount: 777.43 });
      expect(seen.body.acceptance.warnings).toContain('ALLOCATION_HELD_SECURITY_ORDER_UNKNOWN');
      expect(seen.body.acceptance.warnings).not.toContain('ALLOCATION_HELD_ACCRUED_INTEREST_NOT_COVERED');
      const held = await collected({ amount: 777.43 });
      expect([await hold(held), await shares(held)]).toEqual([['HELD', 'SECURITY_ORDER_UNKNOWN'], {}]);
      const refused = await http.post(w.u.resp, `/cases/${w.c.c1}/collections/${held}/allocation/complete`, { caseDebtorId: payer.caseDebtorId });
      expect(refused.status).toBe(409);
      expect(refused.body.message).toMatch(/güvencesi en az olan/);
      expect((await preview({ amount: 777.43, designatedClaimItemId: far })).body.acceptance.warnings).not.toContain('ALLOCATION_HELD_SECURITY_ORDER_UNKNOWN');
      expect(await shares(await collected({ amount: 777.43, ...notice(far) }))).toEqual({ [far]: 777.43 });
      expect(near).not.toBe(far);
    });

    describe('muaccel borçtan artan para', () => {
      const due = (amount: number, day: string | null) => item('PRINCIPAL', amount, { ...INTEREST_FREE, dueDate: day ? new Date(`${day}T00:00:00Z`) : null });

      it('vadesi gelmemiş iki borca kalıyorsa bekletilir; muaccel borçta biten ya da hepsini kapatan ödeme bekletilmez', async () => {
        const [ripe, near, far] = [await due(777.43, FIRST), await due(5000, '2027-01-04'), await due(5000, '2027-02-04')];
        expect((await preview({ amount: 1000 })).body.acceptance.warnings).toContain('ALLOCATION_HELD_SECURITY_ORDER_UNKNOWN');
        expect((await preview({ amount: 777.43 })).body.acceptance.warnings).not.toContain('ALLOCATION_HELD_SECURITY_ORDER_UNKNOWN');
        const held = await collected({ amount: 1000 });
        expect([await hold(held), await shares(held)]).toEqual([['HELD', 'SECURITY_ORDER_UNKNOWN'], {}]);
        expect(await shares(await collected({ amount: 777.43 }))).toEqual({ [ripe]: 777.43 });
        expect(await shares(await collected({ amount: 10_000 }))).toEqual({ [near]: 5000, [far]: 5000 });
      });

      it('vadesi yazılmamış borç vadesi gelmemiş borcun arkasına konmaz: vade yazılana kadar bekletilir', async () => {
        const [upcoming, undated] = [await due(5000, '2027-06-04'), await due(5000, null)];
        expect((await preview({ amount: 777.43 })).body.acceptance.warnings).toContain('ALLOCATION_HELD_DEBT_DUE_DATE_UNKNOWN');
        const held = await collected({ amount: 777.43 });
        expect([await hold(held), await shares(held)]).toEqual([['HELD', 'DEBT_DUE_DATE_UNKNOWN'], {}]);
        const complete = () => http.post(w.u.resp, `/cases/${w.c.c1}/collections/${held}/allocation/complete`, { caseDebtorId: payer.caseDebtorId });
        const refused = await complete();
        expect([refused.status, refused.body.message]).toEqual([409, expect.stringMatching(/vadesi yazılı değil/)]);
        await db.claimItem.update({ where: { id: undated }, data: { dueDate: new Date(`${SECOND}T00:00:00Z`) } });
        const done = await complete();
        expect([done.status, done.body.message]).toEqual([201, undefined]);
        expect(await shares(held)).toEqual({ [undated]: 777.43 });
        expect(upcoming).not.toBe(undated);
      });
    });

    it('bekletilen mahsup tamamlanırken kayıttaki seçim uygulanır', async () => {
      const [third, second, first] = [await debt(THIRD), await debt(SECOND), await debt(FIRST)];
      const id = await collected(notice(third));
      expect(await hold(id)).toEqual(['HELD', 'ACCRUED_EXCEEDS_CLAIMED']);
      const interest = await item('POST_INTEREST', 3600);
      const done = await http.post(w.u.resp, `/cases/${w.c.c1}/collections/${id}/allocation/complete`, { caseDebtorId: payer.caseDebtorId });
      expect([done.status, done.body.message]).toEqual([201, undefined]);
      expect(await shares(id)).toEqual({ [interest]: 2400, [third]: 20_000, [first]: 3377.43 });
      expect(second).toBeTruthy();
    });
  });

  it('borçlunun sorumlu olmadığı alacak atlanır; motor ödemeyi aynı alacağa sayar', async () => {
    const other = await db.debtor.create({ data: { tenantId: w.tA, type: 'INDIVIDUAL', name: 'Sentetik İkinci Borçlu' } as never });
    await db.caseDebtor.create({ data: { caseId: w.c.c1, debtorId: other.id, role: 'MUTESELSIL_KEFIL' } });
    const restricted = await debt(FIRST, { isAllDebtorsLiable: false, liableDebtorIds: [other.id] });
    const open = await debt(SECOND);
    const interest = await item('POST_INTEREST', 3000);
    const id = await collected({ amount: 5777.43, caseDebtorId: payer.caseDebtorId });
    expect(await shares(id)).toEqual({ [interest]: 1200, [open]: 4577.43 });
    expect((await cover()).allocationVerified).toBe(true);
    const held = await collected({ amount: 100, caseDebtorId: payer.caseDebtorId, debtDesignation: { claimItemId: restricted, basis: 'DEBTOR_NOTICE', noticeDate: PAID } });
    expect(await hold(held)).toEqual(['HELD', 'DESIGNATED_DEBT_NOT_LIABLE']);
  });

  it('kayıtlı ödemenin açıklaması sonradan teminat diye değiştirilemez; onaylanırsa değişir (iki uç)', async () => {
    await item('PRINCIPAL', 5000, INTEREST_FREE);
    const id = await collected({ amount: 777.43, description: 'Sentetik ödeme' });
    const change = (method: 'patch' | 'put', path: string, body: object) => request(app.getHttpServer())[method](path).set('x-test-user-id', w.u.resp).send(body);
    for (const [method, path] of [['patch', `/cases/${w.c.c1}/collections/${id}`], ['put', `/collections/${id}`]] as const) {
      const refused = await change(method, path, { description: 'İcra TEMİNATI' });
      expect([refused.status, refused.body.code]).toEqual([409, 'COLLECTION_LOOKS_LIKE_SECURITY_DEPOSIT']);
      expect((await db.collection.findUniqueOrThrow({ where: { id } })).description).not.toMatch(/TEM/);
      expect((await change(method, path, { description: 'Teminat değil, borç ödemesi', confirmedNotSecurityDeposit: true })).status).toBe(200);
      await db.collection.update({ where: { id }, data: { description: 'Sentetik ödeme' } });
    }
  });
});

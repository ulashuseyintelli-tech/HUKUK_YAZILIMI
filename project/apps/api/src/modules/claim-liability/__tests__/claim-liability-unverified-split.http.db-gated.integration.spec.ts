// CaseModule grafiği pdf-poppler'a uzanır; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { accruing, INTEREST_FREE, seedClaimItem } from '../../../../test/interest-claim-seeds';
import { buildScopeApp, createScopeWorld, grantClientFinanceView, scopeHttp, type ScopeWorld } from '../../../../test/p3-scope-world';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { CaseModule } from '../../case/case.module';
import { CollectionModule } from '../../collection/collection.module';
import { BalanceShadowCompareModule } from '../../balance-shadow-compare/balance-shadow-compare.module';
import { ClaimLiabilityModule } from '../claim-liability.module';

/**
 * Owner kararı 27.12.2026, soru 19-A + 61-A — tahsilat ayrımı doğrulanamayan dosyada sorumluluk önizlemesi ve hesap özetinin teşhis
 * blokları da rakam vermez; mali izni olmayan kişi hiçbirini açamaz ve tahsilatın varlığını yanıttan anlayamaz.
 * Gerçek HTTP + gerçek faiz motoru + tek kullanımlık PostgreSQL; bütün kayıtlar sentetiktir. Mali izin kuralı açıktır.
 */
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('19-A / 61-A requires disposable TEST_DATABASE_URL in CI.');
const describeDb = url ? describe : describe.skip;
const PAID = 777.43;

describeDb('19-A / 61-A — doğrulanmamış tahsilat ayrımı hiçbir yanıtta rakam olmaz', () => {
  jest.setTimeout(300_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  let itemId = '';
  let debtorIds: string[] = [];
  const previousFlag = process.env.CLAIM_LIABILITY_SELECTION_ENABLED;
  const restore = (key: string, value: string | undefined) => { if (value === undefined) delete process.env[key]; else process.env[key] = value; };
  const http = scopeHttp(() => app);

  beforeAll(async () => {
    process.env.CLAIM_LIABILITY_SELECTION_ENABLED = 'true';
    db = new PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [CaseModule, CollectionModule, ClaimLiabilityModule, BalanceShadowCompareModule]);
  });
  afterAll(async () => {
    restore('CLAIM_LIABILITY_SELECTION_ENABLED', previousFlag);
    await app?.close();
    await db.$disconnect();
  });
  beforeEach(async () => {
    w = await createScopeWorld(db, 'ayrim');
    const client = await db.client.create({ data: { tenantId: w.tA, displayName: 'Sentetik Alacaklı', type: 'COMPANY' } as never });
    await db.case.update({ where: { id: w.c.c1 }, data: { clientId: client.id, currency: 'TRY', caseStatus: 'DERDEST', principalAmount: 10_000 } });
    await db.caseLawyer.create({ data: { caseId: w.c.c1, lawyerId: w.lawyer.resp, casePermissions: { canEditFinance: true } } });
    await grantClientFinanceView(db, w.tA, client.id, [w.u.resp]);
    debtorIds = [];
    for (const name of ['Sentetik Borçlu 1', 'Sentetik Borçlu 2']) {
      const debtor = await db.debtor.create({ data: { tenantId: w.tA, type: 'INDIVIDUAL', name } as never });
      debtorIds.push((await db.caseDebtor.create({ data: { caseId: w.c.c1, debtorId: debtor.id, role: 'ASIL_BORCLU' } })).id);
    }
  });

  /** Tamamı anaparaya yazılmış tahsilat: faiz işleyen kalemde ayrım doğrulanamaz, faizsiz kalemde doğrulanır. */
  const paid = async (interest: Record<string, unknown>) => {
    itemId = await seedClaimItem(db, { tenantId: w.tA, caseId: w.c.c1 }, 'PRINCIPAL', 10_000, { ...interest, collectedAmount: PAID });
    const day = new Date('2026-10-01T00:00:00Z');
    const collection = await db.collection.create({ data: {
      tenantId: w.tA, caseId: w.c.c1, amount: PAID, currency: 'TRY', date: day, type: 'TAHSILAT', channel: 'BANKA', status: 'CONFIRMED', idempotencyKey: `ayrim-${w.suffix}`,
    } as never });
    await db.ledgerEntry.create({ data: {
      tenantId: w.tA, caseId: w.c.c1, collectionId: collection.id, entryType: 'PAYMENT', status: 'CONFIRMED', amount: PAID, currency: 'TRY',
      entryDate: day, effectiveDate: day, allocations: { create: [{ claimItemId: itemId, amount: PAID, allocationOrder: 1 }] },
    } });
  };
  const selection = (cap?: string) => [{
    claimItemId: itemId, mode: cap ? 'CAPPED' : 'JOINT_AND_SEVERAL', basis: 'OTHER', basisNote: 'Sentetik dayanak',
    parties: debtorIds.map((caseDebtorId) => ({ caseDebtorId, ...(cap ? { limitAmount: cap } : {}) })),
  }];
  const preview = (user = w.u.resp, cap?: string) => http.post(user, `/cases/${w.c.c1}/claim-liability/preview`, { selections: selection(cap) });
  const summary = (user = w.u.resp) => http.get(user, `/cases/${w.c.c1}/calculation-summary?date=2026-10-11`);
  /** Tahsilat ayrımından türeyen rakamlar: tahsil edilen ve ondan çıkan kalan. */
  const DERIVED = /777\.43|9222\.57/;

  it('önizleme: ayrım doğrulanamıyorsa tahsil edilen, ortak kalan ve borçlu rakamları boş, uyarı açık; kalem tutarı kalır', async () => {
    await paid(accruing('2026-09-01'));
    const res = await preview();
    expect([res.status, res.body.message]).toEqual([201, undefined]);
    expect(res.body).toMatchObject({ mahsupDogrulanamadi: true, mahsupNotu: expect.stringMatching(/doğrulanamadı/) });
    expect(res.body.kalemler[0]).toMatchObject({ tutar: 10_000, tahsilEdilen: null, ortakKalan: null });
    for (const row of res.body.kalemler[0].borclular) {
      expect(row).toMatchObject({ borcluHesabinaMahsup: null, oncekiKalanSorumluluk: null, sonrakiKalanSorumluluk: null });
    }
    expect(JSON.stringify(res.body)).not.toMatch(DERIVED);
  });

  it('geçmiş tahsilatla uzlaşmayan seçimin reddi de doğrulanmamış tutarı söylemez', async () => {
    await paid(accruing('2026-09-01'));
    const shown = await preview(w.u.resp, '100.00');
    expect(shown.body.kalemler[0].engeller.length).toBeGreaterThan(0);
    const refused = await http.post(w.u.resp, `/cases/${w.c.c1}/claim-liability/request`, { selections: selection('100.00'), onizlemeOzeti: shown.body.onizlemeOzeti });
    expect([refused.status, refused.body.code]).toEqual([409, 'LIABILITY_SELECTION_BLOCKED']);
    for (const body of [shown.body, refused.body]) expect(JSON.stringify(body)).not.toMatch(DERIVED);
  });

  it('hesap özeti: kalan borç boşken teşhis blokları da rakam taşımaz', async () => {
    await paid(accruing('2026-09-01'));
    const { status, body } = await summary();
    expect([status, body.tahsilatAyrimiDogrulandi, body.kalanBorc, body.kalanAnapara]).toEqual([200, false, null, null]);
    expect(body.canonicalShadow).toMatchObject({ status: 'UNAVAILABLE', errorCode: 'COLLECTION_SPLIT_UNVERIFIED', legacyKalanBorc: null, canonicalTotalDue: null });
    expect(body.canonicalShadow.currencyResults).toBeUndefined();
    const remaining = body.canonicalShadow.scopeComparisonMatrix.filter((row: { legacyField: string }) => row.legacyField === 'kalanBorc');
    expect(remaining.length).toBeGreaterThan(0);
    for (const row of remaining) expect(row).toMatchObject({ legacyValue: null, canonicalValue: null, delta: null });
    expect(body.canonicalCompatibility).toMatchObject({ status: 'UNAVAILABLE', unavailableReason: 'COLLECTION_SPLIT_UNVERIFIED', canonical: null, parity: { entries: [] } });
    // Kasaya giren para ayrımdan türemez ve görünür kalır; ondan çıkarılan kalan hiçbir yerde yoktur.
    expect(body.toplamTahsilat).toBe(PAID);
    expect(JSON.stringify(body)).not.toMatch(/9222\.57/);
  });

  it('bakiye karşılaştırma ucu: ayrım doğrulanamıyorsa iki borç da boş ve nedeni yazılı, doğrulanınca görünür', async () => {
    const compare = async () => (await http.get(w.u.resp, `/balance-compare/case/${w.c.c1}?asOfDate=2026-10-11`));
    await paid(INTEREST_FREE);
    const open = await compare();
    expect([open.status, open.body.comparisons[0]]).toEqual([200, expect.objectContaining({ engineTotalDue: 9222.57 })]);
    await db.claimItem.update({ where: { id: itemId }, data: accruing('2026-09-01') as never });
    const { status, body } = await compare();
    expect([status, body.comparisons[0]]).toEqual([200, expect.objectContaining({ engineTotalDue: null, summarySonBorc: null, delta: null })]);
    expect(body.engineDiagnostics.fatal).toContainEqual({ code: 'COLLECTION_SPLIT_UNVERIFIED', caseId: w.c.c1 });
    expect(JSON.stringify(body)).not.toMatch(/9222\.57/);
  });

  it('hesap özeti: kaleme yazılmamış eski ödeme varken çek tazminatının kalanı da gösterilmez', async () => {
    await seedClaimItem(db, { tenantId: w.tA, caseId: w.c.c1 }, 'PRINCIPAL', 20_000, INTEREST_FREE);
    await seedClaimItem(db, { tenantId: w.tA, caseId: w.c.c1 }, 'CHECK_PENALTY', 2_000, INTEREST_FREE);
    expect((await summary()).body.tazminatDurumu.kalemler[0]).toMatchObject({ tutar: 2_000, tahsilEdilen: 0, kalan: 2_000 });
    await db.ledgerEntry.create({ data: { tenantId: w.tA, caseId: w.c.c1, entryType: 'PAYMENT', status: 'CONFIRMED', amount: 3_000, currency: 'TRY', entryDate: new Date('2026-10-01T00:00:00Z') } });
    const { body } = await summary();
    expect(body.tazminatDurumu).toMatchObject({ tutar: 2_000, mesaj: expect.stringMatching(/kalanı gösterilmiyor/), kalemler: [{ tutar: 2_000, tahsilEdilen: null, kalan: null }] });
  });

  it('ayrım doğrulanan dosyada rakamlar aynen görünür', async () => {
    await paid(INTEREST_FREE);
    const shown = await preview();
    expect(shown.body.mahsupDogrulanamadi).toBeUndefined();
    expect(shown.body.kalemler[0]).toMatchObject({ tahsilEdilen: PAID, ortakKalan: 9222.57 });
    const { body } = await summary();
    expect([body.tahsilatAyrimiDogrulandi, body.canonicalShadow.status]).toEqual([true, 'OK']);
    expect(typeof body.kalanBorc).toBe('number');
    expect(body.canonicalCompatibility.canonical).not.toBeNull();
  });

  it('kaleme yazılmamış eski ödeme varken önizleme onu yok sayan tutar göstermez', async () => {
    itemId = await seedClaimItem(db, { tenantId: w.tA, caseId: w.c.c1 }, 'PRINCIPAL', 10_000, INTEREST_FREE);
    expect((await preview()).body.kalemler[0]).toMatchObject({ tahsilEdilen: 0, ortakKalan: 10_000 });
    await db.ledgerEntry.create({ data: { tenantId: w.tA, caseId: w.c.c1, entryType: 'PAYMENT', status: 'CONFIRMED', amount: 4_000, currency: 'TRY', entryDate: new Date('2026-10-01T00:00:00Z') } });
    const { body } = await preview();
    expect(body.mahsupDogrulanamadi).toBe(true);
    expect(body.kalemler[0]).toMatchObject({ tutar: 10_000, tahsilEdilen: null, ortakKalan: null });
  });

  describe('ödeme önizlemesi: borçlunun sorumluluğu', () => {
    const debtorOf = async (caseDebtorId: string) => (await db.caseDebtor.findUniqueOrThrow({ where: { id: caseDebtorId } })).debtorId;
    /** Kalemden yalnız birinci borçlu sorumludur; `cap` verilirse o tutara kadar. */
    const only = async (cap?: number) => {
      if (cap === undefined) {
        await db.claimItem.update({ where: { id: itemId }, data: { isAllDebtorsLiable: false, liableDebtorIds: [await debtorOf(debtorIds[0])] } });
        return;
      }
      await db.claimItemLiabilitySet.create({ data: {
        tenantId: w.tA, caseId: w.c.c1, claimItemId: itemId, version: 1, mode: 'CAPPED', limitScope: 'ITEM_AMOUNT', basis: 'COURT_JUDGMENT', decidedByUserId: w.u.resp, decidedAt: new Date(), appliedVia: 'SINGLE',
        parties: { create: [{ caseDebtorId: debtorIds[0], limitAmount: cap, unlimited: false, sortOrder: 0 }] },
      } });
      await db.claimItem.update({ where: { id: itemId }, data: { isAllDebtorsLiable: false, liableDebtorIds: [] } });
    };
    const pay = (amount: number) => http.post(w.u.resp, `/cases/${w.c.c1}/payment-preview`, { amount, currency: 'TRY', paymentDate: '2026-10-11', caseDebtorId: debtorIds[0] });
    const EMPTY = { currentOutstandingAmount: null, projectedOutstandingAmount: null };

    it('kaleme yazılmamış eski ödeme varken tavan ve aşan tutar da gösterilmez', async () => {
      itemId = await seedClaimItem(db, { tenantId: w.tA, caseId: w.c.c1 }, 'PRINCIPAL', 10_000, INTEREST_FREE);
      await only(8_000);
      expect((await pay(9_000)).body).toMatchObject({ balanceImpact: { currentOutstandingAmount: 8_000 }, liability: { debtorCapacityAmount: 8_000, excessAmount: 1_000 } });
      await db.ledgerEntry.create({ data: { tenantId: w.tA, caseId: w.c.c1, entryType: 'PAYMENT', status: 'CONFIRMED', amount: 4_000, currency: 'TRY', entryDate: new Date('2026-10-01T00:00:00Z') } });
      const { body } = await pay(9_000);
      expect(body).toMatchObject({ balanceImpact: { ...EMPTY, unavailableReason: expect.stringMatching(/dağıtılmamış eski bir ödeme/) }, liability: { debtorCapacityAmount: null, excessAmount: null } });
      expect(body.acceptance.warnings).toContain('CURRENT_BALANCE_UNAVAILABLE');
    });

    it.each([['yalnız sorumlu', undefined], ['tavanlı', 8_000]])('ayrım doğrulanamıyorsa %s borçlunun kalanı da gösterilmez', async (_ad, cap) => {
      await paid(accruing('2026-09-01'));
      await only(cap);
      const { body } = await pay(500);
      expect(body.balanceImpact).toMatchObject({ ...EMPTY, unavailableReason: expect.stringMatching(/ayrımı doğrulanamadı/) });
      expect(body.acceptance.warnings).toContain('CURRENT_BALANCE_UNAVAILABLE');
      expect(JSON.stringify(body)).not.toMatch(/9222\.57|7222\.57/);
    });

    it('kaleme yazılmamış eski ödeme varken mahsup edilebilen tutar da gösterilmez, ret kararı kalır', async () => {
      itemId = await seedClaimItem(db, { tenantId: w.tA, caseId: w.c.c1 }, 'PRINCIPAL', 10_000, INTEREST_FREE);
      await only();
      expect((await pay(12_000)).body.remainder).toEqual({ allocatableAmount: 10_000, excessAmount: 2_000, handling: 'REJECTED' });
      await db.ledgerEntry.create({ data: { tenantId: w.tA, caseId: w.c.c1, entryType: 'PAYMENT', status: 'CONFIRMED', amount: 4_000, currency: 'TRY', entryDate: new Date('2026-10-01T00:00:00Z') } });
      const { body } = await pay(12_000);
      expect([body.remainder, body.acceptance.wouldAccept]).toEqual([{ allocatableAmount: null, excessAmount: null, handling: 'REJECTED' }, false]);
    });

    describe('icra dairesinden gelen ödeme, herkesin sorumlu olduğu kalem', () => {
      const office = (amount: number) => http.post(w.u.resp, `/cases/${w.c.c1}/payment-preview`, { amount, currency: 'TRY', paymentDate: '2026-10-11', channel: 'ICRA_DAIRESI' });
      const HELD = { allocatableAmount: null, excessAmount: null, handling: 'ALLOCATION_HELD' };

      it('kaleme yazılmamış eski ödeme varken mahsup tutarı gösterilmez; dosyanın kalanı görünür', async () => {
        await seedClaimItem(db, { tenantId: w.tA, caseId: w.c.c1 }, 'PRINCIPAL', 10_000, INTEREST_FREE);
        expect((await office(12_000)).body.remainder).toEqual({ allocatableAmount: 10_000, excessAmount: 2_000, handling: 'ALLOCATION_HELD' });
        await db.ledgerEntry.create({ data: { tenantId: w.tA, caseId: w.c.c1, entryType: 'PAYMENT', status: 'CONFIRMED', amount: 4_000, currency: 'TRY', entryDate: new Date('2026-10-01T00:00:00Z') } });
        const { body } = await office(12_000);
        expect([body.remainder, body.balanceImpact.currentOutstandingAmount]).toEqual([HELD, 6_000]);
      });

      it('yalnız masraf alacaklı dosyada tutar doğrudur ve kalır', async () => {
        await seedClaimItem(db, { tenantId: w.tA, caseId: w.c.c1 }, 'EXPENSE', 1_000, INTEREST_FREE);
        const { body } = await office(1_200);
        expect([body.balanceImpact.currentOutstandingAmount, body.remainder]).toEqual([null, { allocatableAmount: 1_000, excessAmount: 200, handling: 'ALLOCATION_HELD' }]);
      });

      it('ayrım doğrulanamıyorsa mahsup tutarı da gösterilmez', async () => {
        await paid(INTEREST_FREE);
        expect((await office(12_000)).body.remainder).toEqual({ allocatableAmount: 9222.57, excessAmount: 2777.43, handling: 'ALLOCATION_HELD' });
        // Ödemenin yarısı iptal edilmiş masrafa yazılmış: dağılım artık kuralla uyuşmaz
        const masraf = await seedClaimItem(db, { tenantId: w.tA, caseId: w.c.c1 }, 'EXPENSE', 400, { ...INTEREST_FREE, collectedAmount: 400, status: 'CANCELLED' });
        await db.ledgerAllocation.updateMany({ where: { claimItemId: itemId }, data: { amount: PAID - 400 } });
        await db.ledgerAllocation.create({ data: { ledgerEntryId: (await db.ledgerEntry.findFirstOrThrow({ where: { caseId: w.c.c1 } })).id, claimItemId: masraf, amount: 400, allocationOrder: 2 } });
        await db.claimItem.update({ where: { id: itemId }, data: { collectedAmount: PAID - 400 } });
        const { body } = await office(12_000);
        expect([body.balanceImpact.currentOutstandingAmount, body.remainder]).toEqual([null, HELD]);
      });
    });

    it('ayrım doğrulanan dosyada borçlunun kalanı görünür', async () => {
      await paid(INTEREST_FREE);
      await only();
      const { body } = await pay(500);
      expect(body.balanceImpact).toMatchObject({ currentOutstandingAmount: 9222.57, appliedAmount: 500, projectedOutstandingAmount: 8722.57 });
    });
  });

  it('mali izni olmayan kişi: tahsilatlı ve tahsilatsız dosyada aynı ret, rakam ve iz yok', async () => {
    const answers = async () => {
      const all = [await preview(w.u.nobody), await summary(w.u.nobody), await http.get(w.u.nobody, `/cases/${w.c.c1}/claim-liability`)];
      expect(all.map((res) => res.status)).toEqual([403, 403, 403]);
      return all.map((res) => JSON.stringify(res.body));
    };
    itemId = 'kalem-yok';
    const empty = await answers();
    await paid(accruing('2026-09-01'));
    expect(await answers()).toEqual(empty);
  });
});

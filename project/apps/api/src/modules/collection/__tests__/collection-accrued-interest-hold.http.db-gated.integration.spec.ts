// CaseModule grafiği `pdf-poppler`'ı yükler; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { accruing, INTEREST_FREE, seedClaimItem } from '../../../../test/interest-claim-seeds';
import { buildScopeApp, createScopeWorld, scopeHttp, type ScopeWorld } from '../../../../test/p3-scope-world';
import { grantClientFinance } from '../../../../test/finance-access';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { CaseModule } from '../../case/case.module';
import { CollectionModule } from '../collection.module';

/**
 * YR-4 (talimat tercihi 26.12.2026, kesin onay ayrıca alınacak) — işlemiş faizi kalemlerce karşılanmayan ya da hesaplanamayan
 * dosyada mahsup bekletilir. Gerçek HTTP + gerçek faiz motoru + tek kullanımlık PostgreSQL; bütün kayıtlar sentetiktir.
 * Kanıt: tahsilat, yevmiye ve ödeme olayı durur; defter, gölge dağıtım ve kalem tutarı DEĞİŞMEZ; bekletme tamamlama ile aşılmaz.
 */
const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('YR-4 requires disposable TEST_DATABASE_URL in CI.');
const describeDb = url ? describe : describe.skip;

describeDb('YR-4 — işlemiş faiz karşılanmadan mahsup yapılmaz', () => {
  jest.setTimeout(300_000);
  let db: PrismaClient;
  let app: INestApplication;
  let w: ScopeWorld;
  let caseDebtorId: string;
  const http = scopeHttp(() => app);
  const START = '2026-09-01';
  const PAID = '2026-10-01'; // 30 gün → 10.000 anaparada 300,00 faiz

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
    w = await createScopeWorld(db, 'yr4');
    const client = await db.client.create({ data: { tenantId: w.tA, displayName: 'Sentetik Alacaklı', type: 'COMPANY' } as never });
    // Takip günü faizin başladığı gündür: işleyen faiz takip sonrasıdır ve avukat onu "Takip Sonrası Faiz" kalemiyle ekler (19-A).
    // Takip öncesi türler (INTEREST, PRE_INTEREST) motorda ayrıca borca eklenir; aynı dönem için kullanılmaz.
    await db.case.update({ where: { id: w.c.c1 }, data: { clientId: client.id, currency: 'TRY', caseStatus: 'DERDEST', caseDate: new Date(`${START}T00:00:00Z`) } });
    await grantClientFinance(db, w.tA, w.u.resp, client.id); // soru 61-A: tahsilatı kaydeden kişi müvekkilin mali iznini taşır
    await db.caseLawyer.create({ data: { caseId: w.c.c1, lawyerId: w.lawyer.resp } });
    const debtor = await db.debtor.create({ data: { tenantId: w.tA, type: 'INDIVIDUAL', name: 'Sentetik Borçlu' } as never });
    caseDebtorId = (await db.caseDebtor.create({ data: { caseId: w.c.c1, debtorId: debtor.id, role: 'ASIL_BORCLU' } })).id;
  });

  const item = (itemType: string, amount: number, extra: Record<string, unknown> = {}) => seedClaimItem(db, { tenantId: w.tA, caseId: w.c.c1 }, itemType, amount, extra);
  const collect = (extra: Record<string, unknown> = {}, path = `/cases/${w.c.c1}/collections`) => http.post(w.u.resp, path, {
    idempotencyKey: `yr4-${randomUUID()}`, amount: 1000, currency: 'TRY', type: path === '/collections' ? 'BANK_TRANSFER' : 'TAHSILAT', channel: 'BANKA', date: PAID, ...extra,
  });
  const collected = async (extra: Record<string, unknown> = {}, path?: string): Promise<string> => {
    const res = await collect(extra, path);
    expect([res.status, res.body.message]).toEqual([201, undefined]);
    return res.body.id;
  };
  const state = async (collectionId: string) => {
    const [collection, hold, ledger, shadow, journals, events, items] = await Promise.all([
      db.collection.findUniqueOrThrow({ where: { id: collectionId } }),
      db.collectionAllocationHold.findUnique({ where: { collectionId } }),
      db.ledgerEntry.findMany({ where: { collectionId }, include: { allocations: { include: { claimItem: true } } } }),
      db.collectionAllocation.count({ where: { collectionId } }),
      db.accountingJournalEntry.count({ where: { tenantId: w.tA, sourceId: collectionId } }),
      db.icrabotTimelineEntry.count({ where: { tenantId: w.tA, type: 'PAYMENT_RECEIVED', body: { path: ['payload', 'collectionId'], equals: collectionId } } }),
      db.claimItem.findMany({ where: { caseId: w.c.c1 } }),
    ]);
    return {
      status: collection.status, amount: Number(collection.amount), journals, events, shadow,
      hold: hold && { status: hold.status, amount: Number(hold.amount), reason: (hold.metadata as any)?.details?.reasonCode, basis: (hold.metadata as any)?.details?.basis },
      ledger: ledger.map((entry) => entry.allocations.map((a) => [a.claimItem.itemType, Number(a.amount)])),
      collectedOnItems: items.reduce((sum, i) => sum + Number(i.collectedAmount ?? 0), 0),
    };
  };
  const held = (basis: string, amount = 1000) => ({
    status: 'CONFIRMED', amount, journals: 1, events: 1, shadow: 0, hold: { status: 'HELD', amount, reason: 'ACCRUED_INTEREST_NOT_COVERED', basis }, ledger: [], collectedOnItems: 0,
  });

  it.each([['dosya sayfası', undefined], ['tahsilat ucu', '/collections']])('%s: kalemi olmayan işlemiş faiz → tahsilat kaydedilir, tamamı bekletilir', async (_label, path) => {
    await item('PRINCIPAL', 10_000, accruing(START));
    const id = await collected(path ? { caseId: w.c.c1 } : {}, path);
    expect(await state(id)).toEqual(held('ACCRUED_EXCEEDS_CLAIMED'));
    const { metadata } = await db.collectionAllocationHold.findUniqueOrThrow({ where: { collectionId: id } });
    expect((metadata as any).details).toMatchObject({ asOfDate: PAID, accruedInterest: 300, claimedInterest: 0 });
  });

  it('elle verilen dağıtım da gölgeye yazılmaz; borçlu belirtilmiş fazla ödeme reddedilmez, bekletilir', async () => {
    await item('PRINCIPAL', 10_000, accruing(START));
    const manual = await collected({ caseId: w.c.c1, autoAllocate: false, allocations: [{ allocationType: 'PRINCIPAL', amount: 1000 }] }, '/collections');
    expect(await state(manual)).toEqual(held('ACCRUED_EXCEEDS_CLAIMED'));
    const over = await collected({ caseDebtorId, amount: 25_000 });
    expect(await state(over)).toEqual(held('ACCRUED_EXCEEDS_CLAIMED', 25_000));
  });

  it('bekletme tamamlama isteğiyle aşılmaz: 409, sade ileti, hiçbir kayıt değişmez; faiz kalemi eklenince tamamlanır', async () => {
    await item('PRINCIPAL', 10_000, accruing(START));
    const id = await collected();
    const before = await state(id);
    const complete = () => http.post(w.u.resp, `/cases/${w.c.c1}/collections/${id}/allocation/complete`, { caseDebtorId });
    const refused = await complete();
    expect([refused.status, refused.body.code]).toEqual([409, 'ACCRUED_INTEREST_NOT_COVERED']);
    expect(refused.body.message).toMatch(/işleyen faizin alacak kalemlerinde karşılandığı doğrulanamadı/);
    expect(await state(id)).toEqual(before);

    await item('POST_INTEREST', 300, { sortOrder: 1 });
    const done = await complete();
    expect(done.status).toBe(201);
    const after = await state(id);
    expect(after.hold?.status).toBe('RELEASED');
    expect(after.ledger).toEqual([[['POST_INTEREST', 300], ['PRINCIPAL', 700]]]);
  });

  it('işlemiş faiz kuruşu kuruşuna karşılanıyorsa mahsup olağan sırayla yapılır; bir kuruş eksikse bekletilir', async () => {
    await item('PRINCIPAL', 10_000, accruing(START));
    const interest = await item('POST_INTEREST', 300, { sortOrder: 1, demandedAmount: 299.99 });
    expect((await state(await collected())).hold?.basis).toBe('ACCRUED_EXCEEDS_CLAIMED');
    await db.claimItem.update({ where: { id: interest }, data: { demandedAmount: 300 } });
    expect(await state(await collected())).toMatchObject({ hold: null, ledger: [[['POST_INTEREST', 300], ['PRINCIPAL', 700]]] });
  });

  describe('ödemelerin kayıt sırası faizi atlatmaz', () => {
    const complete = (id: string) => http.post(w.u.resp, `/cases/${w.c.c1}/collections/${id}/allocation/complete`, { caseDebtorId });
    const LATER = '2026-10-11'; // 40 gün → 400,00 faiz

    it('faiz kalemini tüketen ileri tarihli ödemeden sonra geriye tarihli ödeme anaparaya yazılmaz, bekletilir', async () => {
      await item('PRINCIPAL', 10_000, accruing(START));
      await item('POST_INTEREST', 400, { sortOrder: 1 });
      expect(await state(await collected({ date: LATER }))).toMatchObject({ hold: null, ledger: [[['POST_INTEREST', 400], ['PRINCIPAL', 600]]] });
      const back = await state(await collected());
      expect(back).toMatchObject({ hold: { status: 'HELD', basis: 'LATER_PAYMENT_ALLOCATED' }, ledger: [], shadow: 0, collectedOnItems: 1000 });
      // Aynı günkü ikinci ödeme etkilenmez: faiz ödenmiştir, yeni faiz işlememiştir.
      expect(await state(await collected({ date: LATER, amount: 100 }))).toMatchObject({ hold: null, ledger: [[['PRINCIPAL', 100]]] });
    });

    it('bekletilen iki ödemeden sonraki tarihli önce tamamlanırsa önceki tarihli tamamlanamaz: 409, sade ileti, kayıt değişmez', async () => {
      await item('PRINCIPAL', 10_000, accruing(START));
      const early = await collected();
      const late = await collected({ date: LATER });
      await item('POST_INTEREST', 400, { sortOrder: 1 });
      expect((await complete(late)).status).toBe(201);
      const before = await state(early);
      const refused = await complete(early);
      expect([refused.status, refused.body.code]).toEqual([409, 'ACCRUED_INTEREST_NOT_COVERED']);
      expect(refused.body.message).toMatch(/daha sonraki tarihli bir ödeme/);
      expect(await state(early)).toEqual(before);
    });

    it('tarih sırasıyla tamamlanan iki ödeme geçer; ikinci ödeme yalnız yeni işleyen faizi arar', async () => {
      await item('PRINCIPAL', 10_000, accruing(START));
      const early = await collected();
      const late = await collected({ date: LATER });
      await item('POST_INTEREST', 300, { sortOrder: 1 });
      expect((await complete(early)).status).toBe(201);
      expect((await complete(late)).status).toBe(409);
      await item('POST_INTEREST', 93, { sortOrder: 2 }); // kalan 9.300 anapara × 10 gün
      expect((await complete(late)).status).toBe(201);
      expect((await state(late)).ledger).toEqual([[['POST_INTEREST', 93], ['PRINCIPAL', 907]]]);
    });

    it('kalemde tahsil edilmiş görünen faiz yeni ödemeyi karşılamış sayılmaz', async () => {
      await item('PRINCIPAL', 10_000, accruing(START));
      await item('POST_INTEREST', 300, { sortOrder: 1, collectedAmount: 300 }); // ödeme kaydı yok
      expect((await state(await collected())).hold?.basis).toBe('ACCRUED_EXCEEDS_CLAIMED');
    });

    it('kayıtlı faizsiz dosyada geriye tarihli ödeme bekletilmez', async () => {
      await item('PRINCIPAL', 10_000, INTEREST_FREE);
      for (const date of [LATER, PAID]) expect((await state(await collected({ date }))).hold).toBeNull();
    });
  });

  it('aynı gün kendisi de dahil önceki ödemeler tabanı bozmaz; sonraki ödeme yeni işleyen faizle ölçülür', async () => {
    await item('PRINCIPAL', 10_000, accruing(START));
    const interest = await item('POST_INTEREST', 300, { sortOrder: 1 });
    await collected();
    expect((await state(await collected({ amount: 100 }))).hold).toBeNull(); // aynı gün
    const later = '2026-10-11'; // kalan 9.200 anapara × 10 gün = 92,00
    expect((await state(await collected({ amount: 100, date: later }))).hold?.basis).toBe('ACCRUED_EXCEEDS_CLAIMED');
    await db.claimItem.update({ where: { id: interest }, data: { demandedAmount: 392 } });
    expect((await state(await collected({ amount: 100, date: later }))).hold).toBeNull();
  });

  describe('ayrım denetimi mahsubun yazıldığı sırayı izler (MALI-1)', () => {
    /** Kapak hesabının doğrulama sonucu ve kalanı; borçlu bakiyesi aynı sonucu söylemelidir. */
    const verified = async () => {
      const balances = await http.get(w.u.resp, `/cases/${w.c.c1}/debtor-balances`);
      const cover = await http.get(w.u.resp, `/collections/cover/${w.c.c1}`);
      expect([balances.status, cover.status, balances.body.mahsupDogrulanamadi ?? false]).toEqual([200, 200, !cover.body.allocationVerified]);
      expect(cover.body.remainingDebt === null).toBe(!cover.body.allocationVerified);
      return cover.body.allocationVerified;
    };
    const complete = async (id: string) => expect((await http.post(w.u.resp, `/cases/${w.c.c1}/collections/${id}/allocation/complete`, { caseDebtorId })).status).toBe(201);
    /** Tahsilat kaydına bağlı olmayan eski defter ödemesi. */
    const legacy = (claimItemId: string, amount: number, at = PAID, extra: Record<string, unknown> = {}) => {
      const day = new Date(`${at}T00:00:00.000Z`);
      return db.ledgerEntry.create({ data: {
        tenantId: w.tA, caseId: w.c.c1, entryType: 'PAYMENT', status: 'CONFIRMED', amount, currency: 'TRY', entryDate: day, effectiveDate: day,
        allocations: { create: [{ claimItemId, amount, allocationOrder: 1 }] }, ...extra,
      } });
    };

    it('aynı gün: önce kaydedilip bekletilen ödeme sonradan tamamlanınca dosya doğrulanmış kalır', async () => {
      await item('PRINCIPAL', 10_000, accruing(START));
      const waiting = await collected();
      await item('POST_INTEREST', 300, { sortOrder: 1 });
      const direct = await collected();
      expect(await verified()).toBe(true);
      await complete(waiting);
      expect((await state(direct)).ledger).toEqual([[['POST_INTEREST', 300], ['PRINCIPAL', 700]]]);
      expect((await state(waiting)).ledger).toEqual([[['PRINCIPAL', 1000]]]);
      expect(await verified()).toBe(true);
    });

    it('aynı gün: bekletilen iki ödeme kayıt sırasının tersiyle tamamlanır; yanlış ayrım yine yakalanır', async () => {
      await item('PRINCIPAL', 10_000, accruing(START));
      const first = await collected();
      const second = await collected();
      const interest = await item('POST_INTEREST', 300, { sortOrder: 1 });
      await complete(second);
      await complete(first);
      expect(await verified()).toBe(true);
      // Faiz payı ilk mahsuptan sonrakine taşınırsa toplam aynı kalsa da ayrım yanlıştır.
      const principal = (await db.claimItem.findFirstOrThrow({ where: { caseId: w.c.c1, itemType: 'PRINCIPAL' } })).id;
      await db.ledgerAllocation.updateMany({ where: { claimItemId: interest, ledgerEntry: { collectionId: second } }, data: { claimItemId: principal } });
      expect(await verified()).toBe(false);
    });

    it('mahsup anı işlemin açılış anı değildir: kilit bekleyen işlemin kaydı sonra yazılmış görünür', async () => {
      const interest = await item('POST_INTEREST', 300);
      const order: string[] = [];
      await db.$transaction(async (early) => {
        await early.$queryRaw`SELECT 1`; // işlem açık, kaydı henüz yok
        order.push((await legacy(interest, 1)).id);
        await new Promise((done) => setTimeout(done, 20));
        const day = new Date(`${PAID}T00:00:00.000Z`);
        order.push((await early.ledgerEntry.create({ data: { tenantId: w.tA, caseId: w.c.c1, entryType: 'PAYMENT', amount: 1, currency: 'TRY', entryDate: day } })).id);
      });
      expect((await db.ledgerEntry.findMany({ where: { caseId: w.c.c1 }, orderBy: { createdAt: 'asc' } })).map((row) => row.id)).toEqual(order);
    });

    it('tahsilata bağlı olmayan eski defter ödemesinin karşıladığı faiz yeni ödemede ikinci kez aranmaz', async () => {
      await item('PRINCIPAL', 10_000, accruing(START));
      await legacy(await item('POST_INTEREST', 300, { sortOrder: 1, collectedAmount: 300 }), 300);
      const id = await collected();
      expect(await state(id)).toMatchObject({ hold: null, ledger: [[['PRINCIPAL', 1000]]] });
      expect(await verified()).toBe(true);
    });

    it('eski defter ödemesi faizin yalnız bir kısmını karşıladıysa kalan faiz yine aranır', async () => {
      await item('PRINCIPAL', 10_000, accruing(START));
      await legacy(await item('POST_INTEREST', 200, { sortOrder: 1, collectedAmount: 200 }), 200);
      expect((await state(await collected())).hold?.basis).toBe('ACCRUED_EXCEEDS_CLAIMED');
    });

    it.each([['geçerli', 'CONFIRMED', 'ACCRUED_EXCEEDS_CLAIMED'], ['iptal edilmiş', 'CANCELLED', undefined]] as const)('%s ters kayıt: eski ödeme motorla aynı biçimde sayılır', async (_name, status, basis) => {
      await item('PRINCIPAL', 10_000, accruing(START));
      const paid = await legacy(await item('POST_INTEREST', 300, { sortOrder: 1, collectedAmount: 300 }), 300);
      await db.ledgerEntry.create({ data: {
        tenantId: w.tA, caseId: w.c.c1, entryType: 'REVERSAL', status, amount: -300, currency: 'TRY', entryDate: paid.entryDate, effectiveDate: paid.entryDate, reversesLedgerEntryId: paid.id,
      } });
      expect((await state(await collected())).hold?.basis).toBe(basis);
    });
  });

  describe('ters kaydı olan eski defter ödemesi (M-3)', () => {
    const LATER = '2026-10-11';
    const complete = (id: string) => http.post(w.u.resp, `/cases/${w.c.c1}/collections/${id}/allocation/complete`, { caseDebtorId });
    /** 100,00'lık eski ödeme ve onu geri alan kayıt; kalemin tahsil edilen tutarı geri alınmıştır. `rows`: geri alınan tutarın kalem satırı var mı. */
    const reversed = async (claimItemId: string, date: string, status: 'CONFIRMED' | 'CANCELLED', rows: boolean) => {
      const at = new Date(`${date}T00:00:00.000Z`);
      const entry = (entryType: 'PAYMENT' | 'REVERSAL', amount: number, extra: Record<string, unknown>) => db.ledgerEntry.create({ data: {
        tenantId: w.tA, caseId: w.c.c1, entryType, amount, currency: 'TRY', entryDate: at, effectiveDate: at, ...extra,
      } as never });
      const allocations = (amount: number) => ({ allocations: { create: [{ claimItemId, amount, allocationOrder: 1 }] } });
      const paid = await entry('PAYMENT', 100, { status: 'CONFIRMED', ...allocations(100) });
      return entry('REVERSAL', -100, { status, reversesLedgerEntryId: paid.id, ...(rows ? allocations(-100) : {}) });
    };
    const seed = async (extra: Record<string, unknown> = {}) => {
      await item('PRINCIPAL', 10_000, accruing(START));
      return item('POST_INTEREST', 300, { sortOrder: 1, ...extra });
    };

    it('daha geç tarihli olsa da geriye tarihli ödemeyi bekletmez', async () => {
      await reversed(await seed(), LATER, 'CONFIRMED', true);
      expect(await state(await collected())).toMatchObject({ hold: null, ledger: [[['POST_INTEREST', 300], ['PRINCIPAL', 700]]] });
    });

    it('ters kaydı iptal edilmişse ödeme geçerlidir: geriye tarihli ödeme bekletilir', async () => {
      await reversed(await seed({ collectedAmount: 100 }), LATER, 'CANCELLED', false);
      expect((await state(await collected())).hold?.basis).toBe('LATER_PAYMENT_ALLOCATED');
    });

    it.each([['daha geç tarihli', LATER], ['aynı günkü', PAID]])('%s ters kaydın kalem satırı yoksa 500 yerine bekletilir; önizleme de söyler, tamamlama nedeni yazar', async (_name, date) => {
      const interest = await seed();
      const reversal = await reversed(interest, date, 'CONFIRMED', false);
      const preview = await http.post(w.u.resp, `/cases/${w.c.c1}/payment-preview`, { amount: 1000, paymentDate: PAID, currency: 'TRY', caseDebtorId });
      expect(preview.body.acceptance.warnings).toContain('ALLOCATION_HELD_ACCRUED_INTEREST_NOT_COVERED');
      const id = await collected();
      const before = await state(id);
      expect(before).toEqual(held('REVERSAL_ALLOCATION_MISSING'));
      const refused = await complete(id);
      expect([refused.status, refused.body.code]).toEqual([409, 'ACCRUED_INTEREST_NOT_COVERED']);
      expect(refused.body.message).toMatch(/geri alınmış eski bir ödemenin hangi alacak kalemlerinden geri alındığı kayıtlı değil/);
      expect(await state(id)).toEqual(before);
      // Eksik satır tamamlanınca bekletme olağan yoldan kalkar.
      await db.ledgerAllocation.create({ data: { ledgerEntryId: reversal.id, claimItemId: interest, amount: -100, allocationOrder: 1 } });
      expect((await complete(id)).status).toBe(201);
      expect((await state(id)).ledger).toEqual([[['POST_INTEREST', 300], ['PRINCIPAL', 700]]]);
    });

    it('faizsiz dosyada da aynı: kalem satırı olmayan ters kayıt 500 doğurmaz, bekletilir', async () => {
      await reversed(await item('PRINCIPAL', 10_000, INTEREST_FREE), PAID, 'CONFIRMED', false);
      expect(await state(await collected())).toEqual(held('REVERSAL_ALLOCATION_MISSING'));
    });

    it('ödeme eksik satırlı kaleme düşmüyorsa bekletilmez; düştüğü tutarda bekletilir. Önizleme ikisinde de kayıtla aynı', async () => {
      await item('EXPENSE', 1500, { dueDate: new Date(`${START}T00:00:00Z`), ...INTEREST_FREE, sortOrder: 0 });
      await reversed(await item('PRINCIPAL', 10_000, { ...INTEREST_FREE, sortOrder: 1 }), PAID, 'CONFIRMED', false);
      const warnings = async () => (await http.post(w.u.resp, `/cases/${w.c.c1}/payment-preview`, { amount: 1000, paymentDate: PAID, currency: 'TRY', caseDebtorId })).body.acceptance.warnings;
      expect(await warnings()).not.toContain('ALLOCATION_HELD_ACCRUED_INTEREST_NOT_COVERED');
      expect(await state(await collected())).toMatchObject({ hold: null, ledger: [[['EXPENSE', 1000]]] });
      // Masrafta 500 kaldı: aynı tutarın kalanı eksik satırlı anaparaya düşer.
      expect(await warnings()).toContain('ALLOCATION_HELD_ACCRUED_INTEREST_NOT_COVERED');
      expect(await state(await collected())).toMatchObject({ hold: { basis: 'REVERSAL_ALLOCATION_MISSING', amount: 1000 }, ledger: [] });
    });
  });

  it('önceki ödeme masrafa düşmüşse motorun anaparası defterden küçüktür: faiz ölçülemez, bekletilir', async () => {
    await item('PRINCIPAL', 10_000, accruing(START));
    await item('POST_INTEREST', 5000, { sortOrder: 1 });
    await item('EXPENSE', 400, { dueDate: new Date(`${START}T00:00:00Z`), sortOrder: 2, interestAccrualStatus: 'NO_INTEREST' });
    expect((await state(await collected())).hold).toBeNull();
    expect((await state(await collected({ date: '2026-10-11' }))).hold?.basis).toBe('PRINCIPAL_BASE_MISMATCH');
  });

  describe('hesaplanamayan dosya bekletilir', () => {
    it.each<[string, () => Promise<unknown>, string]>([
      ['faiz ayarı belirlenmemiş anapara', () => item('PRINCIPAL', 10_000), 'INTEREST_NOT_COMPUTABLE'],
      ['denetimi eksik faizsizlik beyanı', () => item('PRINCIPAL', 10_000, { interestAccrualStatus: 'NO_INTEREST' }), 'INTEREST_NOT_COMPUTABLE'],
      ['faizli ve faizsiz anapara birlikte', async () => { await item('PRINCIPAL', 10_000, INTEREST_FREE); await item('PRINCIPAL', 5000, accruing(START)); }, 'ACCRUED_EXCEEDS_CLAIMED'],
      ['faiz işleyen fer’i', async () => { await item('PRINCIPAL', 10_000, INTEREST_FREE); await item('ATTORNEY_FEE', 500, accruing(START)); }, 'ANCILLARY_INTEREST_NOT_COMPUTED'],
      ['anaparasız, faiz durumu bilinmeyen', () => item('ATTORNEY_FEE', 500), 'INTEREST_NOT_COMPUTABLE'],
      ['alacak kalemi yok', async () => undefined, 'NO_CLAIM_ITEMS'],
    ])('%s', async (_label, seed, basis) => {
      await seed();
      expect(await state(await collected({ amount: 100 }))).toEqual(held(basis, 100));
    });
  });

  describe('faizsiz dosya etkilenmez', () => {
    it('denetimi tam faizsiz anapara + faiz durumu yazılmamış masraf: önce masraf, sonra anapara; ikinci ödeme de geçer', async () => {
      await item('PRINCIPAL', 10_000, INTEREST_FREE);
      await item('EXPENSE', 200, { dueDate: new Date(`${START}T00:00:00Z`), sortOrder: 1 });
      const first = await state(await collected());
      expect(first).toMatchObject({ hold: null, ledger: [[['EXPENSE', 200], ['PRINCIPAL', 800]]] });
      expect(first.shadow).toBeGreaterThan(0);
      expect((await state(await collected({ date: '2026-12-01' }))).hold).toBeNull();
    });
    it('anaparasız, bütün kalemleri faizsiz dosyada iki ödeme de geçer', async () => {
      await item('ATTORNEY_FEE', 500, INTEREST_FREE);
      for (const amount of [100, 200]) expect((await state(await collected({ amount }))).hold).toBeNull();
    });
    it('faizi ödeme gününden sonra başlayan alacak', async () => {
      await item('PRINCIPAL', 10_000, accruing('2026-11-01'));
      for (const date of [PAID, '2026-10-05']) expect((await state(await collected({ date }))).hold).toBeNull();
    });
  });

  it('önizleme kayıtla aynı sonucu söyler; dağıtım kapısı kapalıdır; borçlu bakiyesi nedeni gösterir', async () => {
    await item('PRINCIPAL', 10_000, accruing(START));
    const preview = await http.post(w.u.resp, `/cases/${w.c.c1}/payment-preview`, { amount: 1000, paymentDate: PAID, currency: 'TRY', caseDebtorId });
    expect(preview.status).toBeLessThan(300);
    expect(preview.body.acceptance).toMatchObject({ wouldAccept: true, blockingReasons: [] });
    expect(preview.body.acceptance.warnings).toContain('ALLOCATION_HELD_ACCRUED_INTEREST_NOT_COVERED');
    expect(preview.body.balanceImpact.appliedAmount).toBe(0);
    expect(preview.body.distributionPreview.status).toBe('BLOCKED');
    const id = await collected();
    const balances = await http.get(w.u.resp, `/cases/${w.c.c1}/debtor-balances`);
    expect(balances.body.mahsubuBekleyenTahsilatlar).toEqual([expect.objectContaining({ collectionId: id, tutar: 1000, sebep: 'ACCRUED_INTEREST_NOT_COVERED' })]);
  });
});

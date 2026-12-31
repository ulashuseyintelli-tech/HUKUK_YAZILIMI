// Modül grafiği pdf-poppler'a uzanır; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { offsetDto } from '../../expense-request/__tests__/expense-remaining-world.fixture';
import { CLIENT_REFUSED, describeAdvanceDb, Row, SPEND_PATHS, SpendPath, useAdvanceLimitWorld } from './client-advance-limit.fixture';

/**
 * Karar 20 (MÜVEKKİL BAZI) — mali tutarlılık: her retten sonra defter, sahip kaydı, dosya bakiyesi, yevmiye, bildirim ve BÜTÜN
 * müvekkillerin dosya ekstresi, genel ekstresi ve carisi aynıdır; her kabulden sonra müvekkil ekstreleri ile dosya bakiyesi uyuşur ve
 * önceden var olan her mali satır bit bit aynı kalır. Kuralın kendi sınır senaryoları `client-advance-limit.http…` dosyasındadır.
 * Gerçek HTTP + tek kullanımlık PostgreSQL; bütün kayıtlar sentetiktir.
 */
const D = (value: Prisma.Decimal.Value) => new Prisma.Decimal(value);
const sum = (values: Prisma.Decimal.Value[]) => values.reduce<Prisma.Decimal>((total, value) => total.plus(value), D(0));
const isOffset = (row: Row) => String(row.source).startsWith('disposition_line') && row.type === 'CREDIT';

/** Önce / sonra özeti alınan mali kayıtlar (üretilmiş ekstre belgeleri ve ödemeler dahil). */
const HISTORY: Record<string, string> = {
  BalanceLedger: 'x."tenantId" = $1',
  BalanceLedgerOwner: 'x."tenantId" = $1',
  AccountingJournalEntry: 'x."tenantId" = $1',
  AccountingJournalLine: 'x."tenantId" = $1',
  ClientNotification: 'x."tenantId" = $1',
  ClientOffset: 'x."tenantId" = $1',
  ExpensePayment: 'x."expenseRequestId" IN (SELECT id FROM "ExpenseRequest" WHERE "tenantId" = $1)',
  ClientStatement: 'x."tenantId" = $1',
  ClientStatementLine: 'x."statementId" IN (SELECT id FROM "ClientStatement" WHERE "tenantId" = $1)',
};

describeAdvanceDb('Karar 20 — ret hiçbir mali görünümü, kabul hiçbir eski satırı değiştirmez; ekstreler dosya bakiyesiyle uyuşur', () => {
  jest.setTimeout(300_000);
  const t = useAdvanceLimitWorld('approval');
  const DAY = 86_400_000;
  let sequence = 0;

  /** Tablo → satır kimliği → satırın bütün sütunlarının özeti. */
  const history = async (): Promise<Record<string, Record<string, string>>> => {
    const result: Record<string, Record<string, string>> = {};
    for (const [table, where] of Object.entries(HISTORY)) {
      const rows = await t.db.$queryRawUnsafe<{ id: string; digest: string }[]>(
        `SELECT x.id, md5(row_to_json(x)::text) AS digest FROM "${table}" x WHERE ${where} ORDER BY x.id`, t.w.tenantId);
      result[table] = Object.fromEntries(rows.map((row) => [row.id, row.digest]));
    }
    return result;
  };
  /** Önceki satırların hepsi duruyor ve aynı; tablo başına yeni satır sayısını döner. */
  const expectHistoryKept = async (before: Record<string, Record<string, string>>) => {
    const after = await history();
    const kept = Object.fromEntries(Object.entries(before).map(([table, rows]) => [table, Object.fromEntries(Object.keys(rows).map((id) => [id, after[table][id]]))]));
    expect(kept).toEqual(before);
    return Object.fromEntries(Object.entries(after).map(([table, rows]) => [table, Object.keys(rows).length - Object.keys(before[table]).length]));
  };

  const allClients = async () => (await t.db.client.findMany({ where: { tenantId: t.w.tenantId }, orderBy: { id: 'asc' }, select: { id: true } })).map((c) => c.id);
  const period = () => ({ periodStart: new Date(Date.now() - 60 * DAY).toISOString(), periodEnd: new Date(Date.now() + DAY + (sequence += 1)).toISOString() });
  const statement = (clientId: string, range: Row = period()) => t.http.post(t.w.adminId, `/client-statements/case/${t.w.caseId}`, { ...range, clientId });
  const essence = (res: { status: number; body: Row }) => (res.status !== 201 ? { status: res.status, body: res.body } : {
    status: 201, opening: res.body.openingBalance, closing: res.body.closingBalance,
    lines: res.body.lines.map((l: Row) => [l.lineType, l.refType, l.refId, l.lineDate, l.debit, l.credit, l.runningBalance, l.note]),
  });
  /** Bütün müvekkillerin dört görünümü: dosya ekstresi, genel ekstre, cari özet ve cari hareketler. */
  const views = async () => {
    const result: Row = {};
    for (const id of await allClients()) {
      const accounting = async (path: string) => {
        const res = await t.http.get(t.w.adminId, `/clients/${id}/accounting/${path}`);
        expect([path, res.status]).toEqual([path, 200]);
        return res.body;
      };
      result[id] = {
        file: essence(await statement(id)),
        general: essence(await t.http.post(t.w.adminId, `/client-statements/client/${id}`, period())),
        summary: await accounting(`summary?currency=${t.w.currency}`),
        movements: await accounting(`movements?currency=${t.w.currency}&pageSize=100`),
      };
    }
    return result;
  };

  /** Ret: `code` null ise yanıt kodsuzdur (geçersiz tutar). Mali kayıtların ve bütün müvekkil görünümlerinin aynı kaldığını sınar. */
  const refused = async (path: SpendPath, clientId: string, amount: number, status = 400, code: string | null = CLIENT_REFUSED, body?: Row): Promise<Row> => {
    const seen = await views();
    const [rows, state] = [await history(), await t.snapshot()];
    const res = await t.write(path, clientId, amount, { body });
    expect([path, amount, res.status, res.body.code ?? null]).toEqual([path, amount, status, code]);
    expect(await t.snapshot()).toEqual(state);
    expect(await history()).toEqual(rows);
    expect(await views()).toEqual(seen);
    return res.body;
  };

  /**
   * Dosya bakiyesi = bütün satırlar − dağıtım mahsubu. Sahibi belirsiz satır yoksa bağlı her müvekkilin dosya ekstresindeki avans
   * hareketlerinin toplamı kendi satırlarının toplamıdır ve ekstreler birlikte dosya bakiyesi + mahsubu verir; varsa ekstre 409'dur.
   */
  const reconcile = async () => {
    const ledger = await t.db.balanceLedger.findMany({ where: { tenantId: t.w.tenantId } });
    const file = D((await t.db.caseBalance.findUniqueOrThrow({ where: { caseId: t.w.caseId } })).balance);
    const offsets = sum(ledger.filter(isOffset).map((row) => row.amount));
    expect(sum(ledger.map((row) => row.amount)).minus(offsets).toFixed(2)).toBe(file.toFixed(2));
    const owned = (await t.http.get(t.w.adminId, `/cases/${t.w.caseId}/balance/ownership`)).body;
    const ownerless = owned.rows.some((row: Row) => !row.clientId);
    const sums: Record<string, string> = {};
    for (const client of owned.clients as Row[]) {
      const own = sum(owned.rows.filter((row: Row) => row.clientId === client.id).map((row: Row) => row.amount));
      sums[client.id] = own.toFixed(2);
      if (!client.linked) continue;
      const res = await statement(client.id);
      if (t.w.currency !== 'TRY') expect([res.status, res.body.code]).toEqual([400, 'CLIENT_STATEMENT_UNSUPPORTED_CURRENCY']);
      else if (ownerless) expect([res.status, res.body.code]).toEqual([409, 'CLIENT_STATEMENT_OWNERSHIP_UNDETERMINED']);
      else {
        expect([res.status, res.body.code]).toEqual([201, undefined]);
        let running = D(res.body.openingBalance);
        let advance = running; // dönem 60 gün geriden başlar; devir yalnız dönemden eski avanstır (bu düzende yok)
        for (const line of res.body.lines as Row[]) {
          if (line.refType === 'BalanceLedger') advance = advance.plus(D(line.runningBalance).minus(running));
          running = D(line.runningBalance);
        }
        expect([client.id, advance.toFixed(2), D(res.body.closingBalance).toFixed(2)]).toEqual([client.id, own.toFixed(2), running.toFixed(2)]);
      }
    }
    if (!ownerless) expect(sum(Object.values(sums)).toFixed(2)).toBe(file.plus(offsets).toFixed(2));
    return sums;
  };

  /** Kabul: tek defter satırı, tek sahip kaydı, tek dengeli fiş; bildirim yok (sentetik müvekkillerin adresi yoktur, S12); eski satırlar aynı; ekstreler uyuşur. */
  const accepted = async (path: SpendPath, clientId: string, amount: number): Promise<Record<string, string>> => {
    const rows = await history();
    const { ledgerId } = await t.expectSpent(path, clientId, amount);
    expect(await expectHistoryKept(rows)).toEqual({
      BalanceLedger: 1, BalanceLedgerOwner: 1, AccountingJournalEntry: 1, AccountingJournalLine: 2, ClientNotification: 0, ClientOffset: 0,
      ExpensePayment: 0, ClientStatement: 0, ClientStatementLine: 0,
    });
    const row = await t.db.balanceLedger.findUniqueOrThrow({ where: { id: ledgerId }, include: { owners: true } });
    expect([row.type, D(row.amount).toFixed(2), row.currency, row.owners.map((o) => o.clientId)]).toEqual(['DEBIT', D(-amount).toFixed(2), t.w.currency, [clientId]]);
    const lines = await t.db.accountingJournalLine.findMany({ where: { tenantId: t.w.tenantId, balanceLedgerId: ledgerId } });
    expect(lines.map((l) => [l.direction, l.amount.toFixed(2), l.currency]).sort()).toEqual([['CREDIT', D(amount).toFixed(2), t.w.currency], ['DEBIT', D(amount).toFixed(2), t.w.currency]]);
    return reconcile();
  };

  describe.each(SPEND_PATHS)('%s', (path) => {
    it("iki müvekkil: A 0 / B 5.000 — A'nın gideri hiçbir görünümü değiştirmez; B kendi avansını sonuna kadar kullanır", async () => {
      await t.opening(0, 5000);
      const body = await refused(path, t.a, 1000);
      expect(body.message).not.toMatch(/5\.000|Ortakalacakli/);
      await refused(path, t.a, 0.01);
      expect(await accepted(path, t.b, 5000)).toEqual({ [t.a]: '0.00', [t.b]: '0.00' });
      await refused(path, t.b, 0.01);
    });

    it("iki müvekkil: karışık alacak / gider dizisinde her adımda A + B = dosya bakiyesi; B'nin satırları oynamaz", async () => {
      await t.opening(2000, 5000);
      expect(await accepted(path, t.a, 1000)).toEqual({ [t.a]: '1000.00', [t.b]: '5000.00' });
      expect(await accepted(path, t.b, 4999.99)).toEqual({ [t.a]: '1000.00', [t.b]: '0.01' });
      await refused(path, t.b, 0.02);
      await t.credit(t.b, 10);
      expect(await reconcile()).toEqual({ [t.a]: '1000.00', [t.b]: '10.01' });
      expect(await accepted(path, t.a, 1000)).toEqual({ [t.a]: '0.00', [t.b]: '10.01' });
    });

    it('üç müvekkil: yalnız C’nin avansı varken A ve B gider yazamaz; belirsiz borç üçünden de düşülür ama kimseye yazılmaz', async () => {
      await t.addB();
      const c = (await t.addClient('Ucuncualacakli')).id;
      await t.credit(c, 1000);
      for (const client of [t.a, t.b]) await refused(path, client, 1);
      await t.credit(t.a, 1000);
      await t.credit(t.b, 1000);
      const debt = await t.legacy(-400);
      await refused(path, t.a, 600.01);
      for (const client of [t.a, t.b, c]) {
        await accepted(path, client, 600);
        await refused(path, client, 0.01);
      }
      expect(await t.fileBalance()).toBe(800); // 3 × 400 − 400: belirlenene kadar kimse kullanamaz, dosya eksiye düşmez
      expect((await t.assign(debt, c)).status).toBe(201);
      expect(await reconcile()).toEqual({ [t.a]: '400.00', [t.b]: '400.00', [c]: '0.00' });
      await refused(path, c, 0.01);
      await accepted(path, t.a, 400);
      expect(await accepted(path, t.b, 400)).toEqual({ [t.a]: '0.00', [t.b]: '0.00', [c]: '0.00' });
    });

    it("dosyadan ayrılmış müvekkilin izi sürer: A onun avansını kullanamaz, ayrılan müvekkil adına gider yazılamaz", async () => {
      await t.opening(500, 5000);
      await t.db.caseClient.delete({ where: { id: t.linkB } });
      await refused(path, t.a, 600);
      await refused(path, t.b, 1, 400, 'ADVANCE_CLIENT_INVALID');
      expect(await accepted(path, t.a, 500)).toEqual({ [t.a]: '0.00', [t.b]: '5000.00' });
      await refused(path, t.a, 0.01);
    });

    it('eksideki müvekkil: eski eksi satır değişmez, eksi kapanana kadar ret; B kendi avansının tamamını kullanır (soru 11-B)', async () => {
      await t.addB();
      await t.legacy(-600, t.a);
      await t.legacy(5000, t.b);
      const old = await history();
      await refused(path, t.a, 1);
      const body = await refused(path, t.b, 5000.01);
      expect(body.message).not.toMatch(/4\.400|600/);
      expect(await accepted(path, t.b, 4400)).toEqual({ [t.a]: '-600.00', [t.b]: '600.00' });
      expect(await accepted(path, t.b, 500)).toEqual({ [t.a]: '-600.00', [t.b]: '100.00' }); // dosya bakiyesi eksiye iner
      await t.credit(t.a, 600);
      await refused(path, t.a, 0.01);
      expect(await accepted(path, t.b, 100)).toEqual({ [t.a]: '0.00', [t.b]: '0.00' });
      await t.credit(t.a, 100);
      await accepted(path, t.a, 100);
      await expectHistoryKept(old); // bütün diziden sonra da başlangıçtaki satırlar aynı
    });

    it('belirsiz satırlar: net artı kimseye yazılmaz, net eksi herkesten düşülür; işaretleri değişince sınır da değişir', async () => {
      await t.opening(1000, 1000);
      await t.legacy(500);
      await refused(path, t.a, 1000.01);
      await t.legacy(-300); // net +200: düşülmez
      await refused(path, t.a, 1000.01);
      await t.legacy(-450); // net −250
      const body = await refused(path, t.a, 750.01);
      expect(body.message).toContain('net eksiği');
      await accepted(path, t.a, 750);
      await refused(path, t.b, 750.01);
      await accepted(path, t.b, 750);
    });

    it('kaynağı doğrulanamayan satır kimsenin avansına girmez ve elle belirlenemez; eksi ise herkesten düşülür', async () => {
      await t.opening(300, 0);
      const broken = await t.legacy(5000, null, { source: `expense_payment:yok-${randomUUID()}` });
      const body = await refused(path, t.a, 301);
      expect(body.message).toContain('kaynağı doğrulanamayan');
      expect(body.message).not.toContain('Müvekkili belirle');
      const assigned = await t.assign(broken, t.a);
      expect([assigned.status, assigned.body.code]).toEqual([409, 'BALANCE_LEDGER_OWNER_NOT_ASSIGNABLE']);
      await accepted(path, t.a, 100);
      await t.legacy(-5150, null, { source: `expense_payment:yok-${randomUUID()}:reversal` }); // belirsiz net −150
      await refused(path, t.a, 50.01);
      await accepted(path, t.a, 50);
    });

    it('sonradan ortak olan dosya: sahipsiz eski avans belirlenene kadar iki müvekkile de kapalı, belirlenince yalnız sahibine açık', async () => {
      const old = await t.legacy(2000);
      await t.addB();
      for (const client of [t.a, t.b]) await refused(path, client, 100);
      const rows = await history();
      expect((await t.assign(old, t.a)).status).toBe(201);
      expect((await expectHistoryKept(rows)).BalanceLedger).toBe(0); // belirleme defter satırı yazmaz
      await refused(path, t.b, 100);
      expect(await accepted(path, t.a, 100)).toEqual({ [t.a]: '1900.00', [t.b]: '0.00' });
    });

    it('kuruş: ikili kesirle toplanmaz (0,10 + 0,20 = 0,30), sınır tam kuruştadır, üçüncü ondalık yazılmaz', async () => {
      await t.addB();
      await t.credit(t.b, 9_999_999_999.99);
      await t.credit(t.a, 0.1);
      await t.credit(t.a, 0.2);
      await refused(path, t.a, 0.31);
      await accepted(path, t.a, 0.3);
      await refused(path, t.a, 0.01);
      await t.credit(t.a, 99.99);
      for (let i = 0; i < 3; i += 1) await accepted(path, t.a, 33.33);
      await refused(path, t.a, 0.01);
      const invalid = path === 'debit' ? 'ADVANCE_INVALID_COMMAND' : null;
      for (const amount of [0.001, 10.005, 0, -5]) await refused(path, t.b, amount, 400, invalid);
      expect(await accepted(path, t.b, 9_999_999_999.99)).toEqual({ [t.a]: '0.00', [t.b]: '0.00' });
    });

    it("dağıtım mahsubu: B'nin ekstresinde durur, dosya bakiyesiyle fark tam mahsup kadardır; A'nın parasıyla harcatmaz", async () => {
      await t.opening(5000, 0);
      await t.postOffsetForB(1000);
      expect(await reconcile()).toEqual({ [t.a]: '5000.00', [t.b]: '1000.00' });
      const body = await refused(path, t.b, 1000);
      expect(body.message).toContain('Tahsilat dağıtımındaki avans mahsubu bu tutara dahil değildir');
      await refused(path, t.b, 0.01);
      await t.credit(t.b, 300);
      await refused(path, t.b, 301);
      expect(await accepted(path, t.b, 300)).toEqual({ [t.a]: '5000.00', [t.b]: '1000.00' });
      expect(await accepted(path, t.a, 5000)).toEqual({ [t.a]: '0.00', [t.b]: '1000.00' });
      expect(await t.fileBalance()).toBe(0);
      await refused(path, t.b, 1);
    });

    it('alacaklısı yazılmamış dağıtım mahsubu belgeyle belirlense de harcanamaz', async () => {
      await t.opening(5000, 0);
      await t.postOffsetForB(1000);
      await t.db.collectionDispositionLine.updateMany({ where: { disposition: { tenantId: t.w.tenantId }, type: 'OFFSET_CLIENT_ADVANCE' }, data: { caseClientId: null } });
      const offset = await t.db.balanceLedger.findFirstOrThrow({ where: { tenantId: t.w.tenantId, source: { startsWith: 'disposition_line' } } });
      await refused(path, t.b, 1);
      expect((await t.assign(offset.id, t.b)).body.code).toBe('BALANCE_LEDGER_OWNER_OFFSET_REVIEW_REQUIRED'); // R06b S13: ayrı inceleme
      expect((await t.assign(offset.id, t.b, undefined, { offsetReviewed: true })).status).toBe(201);
      expect(await reconcile()).toEqual({ [t.a]: '5000.00', [t.b]: '1000.00' });
      await refused(path, t.b, 1);
      await accepted(path, t.a, 5000);
    });

    it.each(['USD', 'EUR'] as const)('%s dosyası: müvekkil sınırı aynı para biriminde; ödeme ve belirsiz satır da başkasına açılmaz', async (currency) => {
      await t.reset(currency);
      await t.addB();
      await t.credit(t.b, 500);
      const body = await refused(path, t.a, 1);
      expect(body.message).toContain(currency);
      expect(body.message).not.toMatch(/TL|500/);
      await refused(path, t.b, 50, 409, 'ADVANCE_CURRENCY_MISMATCH', { currency: 'TRY' });
      await refused(path, t.a, 50, 409, 'ADVANCE_CURRENCY_MISMATCH', { currency: 'TRY' }); // yeterlilikten önce
      const paymentId = await t.payA(200);
      await refused(path, t.b, 500.01);
      await refused(path, t.a, 200.01);
      await accepted(path, t.b, 500);
      await refused(path, t.b, 100); // A'nın ödemesi duruyor
      const rows = await history();
      await t.correctPayment(paymentId); // B onu harcayamadığı için geri alınabilir
      await expectHistoryKept(rows);
      expect(await reconcile()).toEqual({ [t.a]: '0.00', [t.b]: '0.00' });
      await t.legacy(300);
      for (const client of [t.a, t.b]) await refused(path, client, 1);
    });

    it('eski satırın para birimi uyuşmuyorsa: sahibi belliyse yalnız o müvekkil, belirsizse herkes ayrı kodla durur', async () => {
      await t.opening(1000, 5000);
      await t.legacy(10, t.a, { currency: 'USD' });
      const body = await refused(path, t.a, 1, 409, 'ADVANCE_LEDGER_CURRENCY_INCONSISTENT');
      expect(body.message).toContain('Sorun seçtiğiniz para biriminde değil');
      await t.expectSpent(path, t.b, 100);
      await t.legacy(10, null, { currency: 'USD' });
      for (const client of [t.a, t.b]) await refused(path, client, 1, 409, 'ADVANCE_LEDGER_CURRENCY_INCONSISTENT');
    });

    it.each(['HITAM', 'INFAZ', 'ACIZ', 'ARŞİV'])('kapalı dosya (%s): avans hareketi bugünkü gibi açık, müvekkil sınırı aynı', async (state) => {
      await t.opening(400, 5000);
      await t.db.case.update({ where: { id: t.w.caseId }, data: state === 'ARŞİV' ? { isArchived: true } : { caseStatus: state as never } });
      await refused(path, t.a, 1000);
      expect(await accepted(path, t.a, 400)).toEqual({ [t.a]: '0.00', [t.b]: '5000.00' });
      expect(await accepted(path, t.b, 5000)).toEqual({ [t.a]: '0.00', [t.b]: '0.00' });
    });

    it('büronun karşıladığı masraf yalnız karşılanan müvekkilin avansını artırır', async () => {
      await t.opening(400, 5000);
      await refused(path, t.a, 1000);
      const rows = await history();
      const paid = await t.http.post(t.w.adminId, '/expense-requests', {
        caseId: t.w.caseId, clientId: t.a, paidByLawyer: true, idempotencyKey: `k20-${randomUUID()}`,
        items: [{ type: 'TEBLIGAT_GIDERI', description: 'Sentetik masraf', amount: 600 }],
      });
      expect([paid.status, paid.body.code]).toEqual([201, undefined]);
      await expectHistoryKept(rows);
      expect(await reconcile()).toEqual({ [t.a]: '1000.00', [t.b]: '5000.00' });
      await refused(path, t.b, 5000.01);
      expect(await accepted(path, t.a, 1000)).toEqual({ [t.a]: '0.00', [t.b]: '5000.00' });
    });

    it('onaylı ödeme düzeltmesi (R06b A1): A eksiye düşer, ekstreler yine dosya bakiyesini verir, B kendi avansının tamamını kullanır (soru 11-B)', async () => {
      await t.opening(0, 5000);
      const paymentId = await t.payA(1000);
      await accepted(path, t.a, 600);
      const rows = await history();
      const message = await t.db.clientNotification.findFirstOrThrow({ where: { tenantId: t.w.tenantId, type: 'PAYMENT_INFO', dedupeKey: { contains: paymentId } } });
      await t.correctPayment(paymentId);
      // Geri alınan ödemenin gönderilmemiş "ödemeniz alınmıştır" iletisi geri çekilir (Z-1): yalnız o satır, yalnız durumu (ve güncelleme anı) değişir.
      const withdrawn = await t.db.clientNotification.findUniqueOrThrow({ where: { id: message.id } });
      expect([message.status, withdrawn]).toEqual(['QUEUED', { ...message, status: 'CANCELLED', updatedAt: withdrawn.updatedAt }]);
      rows.ClientNotification[message.id] = (await history()).ClientNotification[message.id];
      await expectHistoryKept(rows);
      expect(await reconcile()).toEqual({ [t.a]: '-600.00', [t.b]: '5000.00' });
      await refused(path, t.a, 1);
      await refused(path, t.b, 5000.01);
      expect(await accepted(path, t.b, 5000)).toEqual({ [t.a]: '-600.00', [t.b]: '0.00' });
    });

    it("dönem devri: A'nın gideri yalnız kendi son dönemine girer; B'nin iki dönemi ve eski dönem belgesi değişmez", async () => {
      await t.addB();
      const now = new Date();
      const thisMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
      const lastMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
      const createdAt = new Date(lastMonth.getTime() + 14 * DAY);
      await t.legacy(1000, t.a, { createdAt });
      await t.legacy(5000, t.b, { createdAt });
      const closed = () => ({ periodStart: lastMonth.toISOString(), periodEnd: new Date(thisMonth.getTime() - 1 - (sequence += 1)).toISOString() });
      const current = () => ({ periodStart: thisMonth.toISOString(), periodEnd: period().periodEnd });
      const read = async (clientId: string, range: Row) => essence(await statement(clientId, range)) as Row;
      const before = { a: await read(t.a, closed()), b: await read(t.b, closed()), bNow: await read(t.b, current()) };
      expect([before.a.closing, before.b.closing].map(Number)).toEqual([1000, 5000]);
      await refused(path, t.a, 1000.01);
      const ledgerId = (await t.db.balanceLedger.findMany({ where: { tenantId: t.w.tenantId } })).map((row) => row.id);
      await accepted(path, t.a, 400);
      expect({ a: await read(t.a, closed()), b: await read(t.b, closed()), bNow: await read(t.b, current()) }).toEqual(before);
      const aNow = await read(t.a, current());
      expect([Number(aNow.opening), Number(aNow.closing)]).toEqual([1000, 5600]); // 1.000 − 400 + dünyanın 5.000 ödenecek payı
      const spent = aNow.lines.filter((line: Row) => line[1] === 'BalanceLedger');
      expect(spent).toHaveLength(1);
      expect(ledgerId).not.toContain(spent[0][2]);
    });
  });

  it('A’nın alacağının kendi masrafına mahsubu iki müvekkilin avansını ve sınırını değiştirmez', async () => {
    await t.opening(400, 5000);
    const [shown, before] = [await t.shownAdvances(), await views()];
    const rows = await history();
    const offset = await t.http.post(t.w.adminId, '/client-offsets', offsetDto(t.w, 300, 'k20-mahsup'));
    expect([offset.status, offset.body.code]).toEqual([201, undefined]);
    expect((await expectHistoryKept(rows)).BalanceLedger).toBe(0);
    const after = await views();
    expect([Number(before[t.a].file.closing) - Number(after[t.a].file.closing), await t.shownAdvances()]).toEqual([300, shown]);
    expect([after[t.b].file, after[t.b].general]).toEqual([before[t.b].file, before[t.b].general]);
    for (const path of SPEND_PATHS) await refused(path, t.a, 400.01);
    expect(await accepted('debit', t.a, 400)).toEqual({ [t.a]: '0.00', [t.b]: '5000.00' });
  });
});

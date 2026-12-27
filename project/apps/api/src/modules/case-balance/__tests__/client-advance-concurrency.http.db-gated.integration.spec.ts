// Modül grafiği pdf-poppler'a uzanır; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { clientOffsetLockKey } from '../../client-settlement/expense-remaining-lock';
import { CaseBalanceService } from '../case-balance.service';
import { CLIENT_REFUSED, describeAdvanceDb, Row, SPEND_PATHS, useAdvanceLimitWorld } from './client-advance-limit.fixture';

/**
 * Karar 20 (MÜVEKKİL BAZI) — ödeme geri alma, iptal ve EŞ ZAMANLILIK. Gerçek HTTP + tek kullanımlık PostgreSQL; bütün kayıtlar sentetiktir.
 *
 * Her çift 30 tur koşar, her turda büro ve dosya yeniden kurulur:
 *  - 20 KAPILI tur (iki sıra 10'ar): test kilidi tutarken iki istek sırayla kuyruğa girer; ikisinin de PostgreSQL'de beklediği ölçülür.
 *    Kapı açılınca avans hesabı satırı bir an daha tutulur: ilk istek kilidi almış ve durmuşken ikincinin DOĞRUDAN ONU beklediği
 *    `pg_blocking_pids` ile gösterilir. Kilit kuyruğu ilk gelene verir; sonuç bu yüzden turun sırasına göre kesindir.
 *  - 10 SERBEST tur: istekler birlikte gönderilir; sonuç iki sıradan birine birebir uymalıdır.
 * Ölü kilit iki yoldan ölçülür: hiçbir istek 5xx dönmez ve PostgreSQL'in ölü kilit sayacı artmaz (sayaç ayrı testte denenir).
 */
type Reply = { status: number; body: Row };
type Send = () => PromiseLike<Reply>;
/** `first` / `second`: kapılı turda hangi isteğin önce kuyruğa girdiği; serbest turda bilinmez. */
type Order = 'first' | 'second' | 'free';

const GATED = 20;
const FREE = 10;
const FILE_REFUSED = 'EXPENSE_PAYMENT_REVERSAL_INSUFFICIENT_BALANCE';
/** Talep ile onay arasında avans değişirse onay hiçbir şey yazmaz. */
const STALE = [409, 'OFFICE_APPROVAL_REQUEST_STALE'];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describeAdvanceDb('Karar 20 — ödeme geri alma, iptal ve eş zamanlı gider', () => {
  jest.setTimeout(600_000);
  const t = useAdvanceLimitWorld('approval');

  const reply = async (send: Send): Promise<Reply> => {
    const { status, body } = await send();
    return { status, body };
  };
  const outcome = (r: Reply) => [r.status, r.body.code];
  const deadlocks = async () => {
    await sleep(1200); // istatistik görünümü gecikmeli yazılır
    return Number((await t.db.$queryRaw<{ n: bigint }[]>`SELECT deadlocks AS n FROM pg_stat_database WHERE datname = current_database()`)[0].n);
  };
  /** Bu veritabanında kilit bekleyen oturumlar ve onları bekletenler. */
  const waiters = () => t.db.$queryRaw<{ pid: number; blockers: number[] }[]>`
    SELECT DISTINCT l.pid, pg_blocking_pids(l.pid) AS blockers FROM pg_locks l
    WHERE NOT l.granted AND l.pid IN (SELECT pid FROM pg_stat_activity WHERE datname = current_database())`;

  /** Dosyanın avans kilidi (ürün kodundaki `lockCaseAdvance` ile aynı anahtar). */
  const advanceGate = () => Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`advance-currency|${t.w.tenantId}|${t.w.caseId}`}, 0))`;
  /** Müvekkilin ortak kalan kilidi (ödeme, iptal, geri alma). */
  const remainingGate = () => Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${clientOffsetLockKey(t.w.tenantId, t.a, 'TRY')}))`;

  /** İki isteği kapıda verilen sırayla kuyruğa sokar. `queued`: kapı kapalıyken bekleyen; `peer`: kapı açıldıktan sonra biri ötekini bekledi. */
  async function gatedRace(gate: Prisma.Sql, sends: [Send, Send]) {
    const pending: Promise<Reply>[] = [];
    let settled = 0;
    let queued = 0;
    let peer = false;
    await t.db.$transaction(async (row) => {
      const [{ pid }] = await row.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      await row.$queryRaw`SELECT id FROM "CaseBalance" WHERE "caseId" = ${t.w.caseId} FOR NO KEY UPDATE`;
      await t.db.$transaction(async (tx) => {
        await tx.$executeRaw(gate);
        for (const send of sends) {
          pending.push(reply(send).finally(() => { settled += 1; }));
          for (let i = 0; i < 300; i += 1) {
            queued = (await waiters()).length;
            if (queued + settled >= pending.length) break;
            await sleep(5);
          }
        }
      }, { timeout: 30_000 });
      // İlk istek kilidi aldı; hesabı yazacaksa bu satırda durur ve ikincisi doğrudan onu bekler.
      for (let i = 0; i < 100 && !peer && settled < 2; i += 1) {
        const now = await waiters();
        peer = now.some((w) => w.blockers.some((blocker) => blocker !== pid));
        if (!peer && now.length + settled >= 2) break; // birbirini değil, hesap satırını bekliyorlar
        await sleep(5);
      }
    }, { timeout: 30_000 });
    return { replies: (await Promise.all(pending)) as [Reply, Reply], queued, peer };
  }

  /**
   * Bir çiftin bütün turları. `peerWaits`: [önce birinci, önce ikinci] sırasında ilk istek avans hesabını yazıyor mu (yazıyorsa ikinci
   * isteğin onu beklediği gösterilebilir; reddedilen ya da hesabı yazmayan istek kilidi anında bırakır).
   */
  async function rounds(pair: {
    setup: () => Promise<void>;
    first: (round: number) => Send;
    second: (round: number) => Send;
    peerWaits: [boolean, boolean];
    gate?: (order: Order) => Prisma.Sql;
    verify: (order: Order, first: Reply, second: Reply) => Promise<void>;
  }) {
    const before = await deadlocks();
    const seen = { queued: 0, peer: 0 };
    const orders: Record<Order, number> = { first: 0, second: 0, free: 0 };
    for (let round = 0; round < GATED + FREE; round += 1) {
      await t.reset();
      await pair.setup();
      const order: Order = round >= GATED ? 'free' : round % 2 ? 'second' : 'first';
      const variant = Math.floor(round / 2); // uç birleşimleri iki sırada da dolaşır
      const sends: [Send, Send] = [pair.first(variant), pair.second(variant)];
      let replies: [Reply, Reply];
      if (order === 'free') {
        replies = (await Promise.all(sends.map(reply))) as [Reply, Reply];
      } else {
        const raced = await gatedRace(pair.gate?.(order) ?? advanceGate(), order === 'first' ? sends : [sends[1], sends[0]]);
        replies = order === 'first' ? raced.replies : [raced.replies[1], raced.replies[0]];
        if (raced.queued === 2) seen.queued += 1;
        if (raced.peer && pair.peerWaits[order === 'first' ? 0 : 1]) seen.peer += 1;
      }
      orders[order] += 1;
      try {
        expect(replies.filter((r) => r.status >= 500)).toEqual([]);
        await pair.verify(order, replies[0], replies[1]);
      } catch (error) {
        (error as Error).message = `Tur ${round} (${order}): ${JSON.stringify(replies.map(outcome))}\n${(error as Error).message}`;
        throw error;
      }
    }
    expect({ orders, seen }).toEqual({
      orders: { first: GATED / 2, second: GATED / 2, free: FREE },
      seen: { queued: GATED, peer: pair.peerWaits.filter(Boolean).length * (GATED / 2) },
    });
    expect((await deadlocks()) - before).toBe(0);
  }

  /** Defterden bağımsız toplam (ürün hesabını kullanmaz): son sahip kaydı, yoksa ödemenin / talebin müvekkili. A + B + sahibi belirsiz = dosya bakiyesi. */
  async function books(unassigned = 0) {
    const tenantId = t.w.tenantId;
    const [rows, payments, requests] = await Promise.all([
      t.db.balanceLedger.findMany({ where: { tenantId }, include: { owners: { orderBy: { version: 'desc' }, take: 1 } } }),
      t.db.expensePayment.findMany({ where: { expenseRequest: { tenantId } }, include: { expenseRequest: true } }),
      t.db.expenseRequest.findMany({ where: { tenantId } }),
    ]);
    const source = new Map([...payments.map((p) => [p.id, p.expenseRequest.clientId] as const), ...requests.map((r) => [r.id, r.clientId] as const)]);
    const sum = (clientId: string) => rows
      .filter((row) => (row.owners[0]?.clientId ?? source.get(row.sourceId ?? '')) === clientId)
      .reduce((total, row) => total.plus(row.amount), new Prisma.Decimal(0)).toNumber();
    const result = { a: sum(t.a), b: sum(t.b), file: await t.fileBalance() };
    expect(result.a + result.b + unassigned).toBe(result.file);
    return { ...result, rows: rows.length };
  }

  const path = (n: number) => SPEND_PATHS[n % 2];
  const spend = (clientId: () => string, amount: number, offset = 0) => (variant: number): Send => () => t.write(path(variant + offset), clientId(), amount);
  const A = () => t.a;
  const B = () => t.b;
  const cancel = (requestId = t.w.expenseRequestId) => t.http.post(t.w.adminId, `/expense-requests/${requestId}/cancel`, { reason: 'Sentetik iptal gerekçesi' });
  const spent = [201, undefined];
  const refused = [400, CLIENT_REFUSED];

  /** B'nin (ya da A'nın) ödenmemiş ikinci masraf talebi. */
  const newRequest = async (clientId: string, amount = 1000) => (await t.db.expenseRequest.create({
    data: { tenantId: t.w.tenantId, caseId: t.w.caseId, clientId, createdById: t.w.adminId, totalAmount: amount, paidTotal: 0, currency: 'TRY', status: 'SENT', expenseApprovalStatus: 'APPROVED' },
  })).id;
  const pay = async (requestId: string, amount: number) => {
    const res = await t.http.post(t.w.adminId, `/expense-requests/${requestId}/payment`, {
      amount, paymentDate: '2026-02-01T10:00:00.000Z', method: 'BANK_TRANSFER', idempotencyKey: `k20e-${randomUUID()}`,
    });
    expect(outcome(res)).toEqual([201, undefined]);
    return (await t.db.expensePayment.findFirstOrThrow({ where: { expenseRequestId: requestId } })).id;
  };
  const reverse = (requestId: string, paymentId: string) => t.correctPayment(paymentId, requestId);

  /** Owner kararı 27.12.2026 (soru 80): düzeltmeyi yazan tek komut ikinci kişinin onayıdır; talep turdan önce açılır, onay yarışır. */
  let approval = '';
  let partner = '';
  const openCorrection = async (paymentId: string) => {
    partner = await t.secondPartner();
    approval = await t.pendingCorrection(paymentId);
  };
  const approveCorrection = () => t.approve(approval, partner);

  describe('eş zamanlı', () => {
    it('sayaç denemesi: gerçek bir ölü kilit PostgreSQL sayacını artırır', async () => {
      const before = await deadlocks();
      const lock = (tx: Prisma.TransactionClient, key: number) => tx.$executeRaw`SELECT pg_advisory_xact_lock(${key}::int, 20)`;
      const cross = (own: number, other: number) => t.db.$transaction(async (tx) => {
        await lock(tx, own);
        await sleep(300);
        await lock(tx, other);
      }, { timeout: 20_000 });
      const results = await Promise.allSettled([cross(1, 2), cross(2, 1)]);
      expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect((await deadlocks()) - before).toBe(1);
    });

    it('aynı müvekkilin iki gideri (800 + 800, avansı 1.000): yalnız biri yazılır, A 200 kalır, B değişmez', async () => {
      await rounds({
        setup: () => t.opening(1000, 5000),
        first: spend(A, 800),
        second: (variant) => spend(A, 800, Math.floor(variant / 2))(variant), // aynı uç ve iki farklı uç birlikte
        peerWaits: [true, true],
        verify: async (order, one, two) => {
          const winner = order === 'free' ? (one.status === 201 ? 'first' : 'second') : order;
          expect([outcome(one), outcome(two)]).toEqual(winner === 'first' ? [spent, refused] : [refused, spent]);
          expect(await books()).toEqual({ a: 200, b: 5000, file: 5200, rows: 3 });
        },
      });
    });

    it('farklı müvekkiller: A avansını aşan 1.500 istese de B kendi 5.000 avansının tamamını kullanır', async () => {
      await rounds({
        setup: () => t.opening(1000, 5000),
        first: spend(A, 1500),
        second: spend(B, 5000, 1),
        peerWaits: [false, true],
        verify: async (_order, a, b) => {
          expect([outcome(a), outcome(b)]).toEqual([refused, spent]);
          expect(await books()).toEqual({ a: 1000, b: 0, file: 1000, rows: 3 });
        },
      });
    });

    it('farklı müvekkiller: ikisi de kendi avansının tamamını aynı anda harcar', async () => {
      await rounds({
        setup: () => t.opening(1000, 5000),
        first: spend(A, 1000),
        second: spend(B, 5000),
        peerWaits: [true, true],
        verify: async (_order, a, b) => {
          expect([outcome(a), outcome(b)]).toEqual([spent, spent]);
          expect(await books()).toEqual({ a: 0, b: 0, file: 0, rows: 4 });
        },
      });
    });

    it('soru 11-B, sahibi belirsiz açık (-200) varken: ikisi de sınırının tamamını aynı anda harcar; açık ikisinden de ayrılı kalır', async () => {
      await rounds({
        setup: async () => {
          await t.opening(1000, 500);
          await t.legacy(-200);
        },
        first: spend(A, 800),
        second: spend(B, 300, 1),
        peerWaits: [true, true],
        verify: async (_order, a, b) => {
          expect([outcome(a), outcome(b)]).toEqual([spent, spent]);
          expect(await books(-200)).toEqual({ a: 200, b: 200, file: 200, rows: 5 });
          await t.expectClientRefused('debit', t.a, 0.01);
          await t.expectClientRefused('expense-actual', t.b, 0.01);
        },
      });
    });

    it('soru 11-B, sahibi belirsiz açık (-200) varken: A sınırını aşar, B aynı anda kendi sınırını harcar; ret ötekini etkilemez', async () => {
      await rounds({
        setup: async () => {
          await t.opening(1000, 500);
          await t.legacy(-200);
        },
        first: spend(A, 800.01),
        second: spend(B, 300),
        peerWaits: [false, true],
        verify: async (_order, a, b) => {
          expect([outcome(a), outcome(b)]).toEqual([refused, spent]);
          expect(await books(-200)).toEqual({ a: 1000, b: 200, file: 1000, rows: 4 });
        },
      });
    });

    it("sahibi belirsiz açık ↔ B'nin gideri: açığın A'nın olduğu onaylanmadan B onu harcayamaz, onaydan sonra tamamını harcar", async () => {
      let approval = '';
      let partner = '';
      await rounds({
        setup: async () => {
          await t.opening(1000, 500);
          const debt = await t.legacy(-200);
          partner = await t.secondPartner();
          approval = (await t.requestOwner(debt, t.a)).body.officeApprovalRequestId;
        },
        first: spend(B, 500),
        second: () => () => t.approve(approval, partner),
        peerWaits: [false, false], // reddedilen gider de sahip kaydı da avans hesabını yazmaz
        verify: async (order, expense, assigned) => {
          expect(outcome(assigned)).toEqual([201, undefined]);
          const written = order === 'free' ? expense.status === 201 : order === 'second';
          expect(outcome(expense)).toEqual(written ? spent : refused);
          expect(await books()).toEqual({ a: 800, b: written ? 0 : 500, file: written ? 800 : 1300, rows: written ? 4 : 3 });
        },
      });
    });

    it('aynı anahtarla iki gider: tek kayıt, iki yanıt aynı deftere işaret eder', async () => {
      let key = '';
      const send = (variant: number): Send => () => t.write(path(variant), t.a, 800, { key });
      await rounds({
        setup: async () => {
          key = randomUUID();
          await t.opening(1000, 5000);
        },
        first: send,
        second: send,
        peerWaits: [true, true],
        verify: async (_order, one, two) => {
          expect([outcome(one), outcome(two)]).toEqual([spent, spent]);
          expect(one.body.ledgerId).toBe(two.body.ledgerId);
          expect(await books()).toEqual({ a: 200, b: 5000, file: 5200, rows: 3 });
        },
      });
    });

    it("gider ↔ A'nın ödemesinin geri alınması: geri alma önceyse gider reddedilir; gider önceyse geri alma dosya yetse de reddedilir (R06b A1)", async () => {
      // Ortak dosyada yanıt dosya toplamını yazmaz (S41); yazımın kendi sonucu sıranın kanıtı olarak hizmetten okunur.
      const service = t.app.get(CaseBalanceService, { strict: false });
      const debit = jest.spyOn(service, 'debit');
      const actual = jest.spyOn(service, 'postExpenseActual');
      await rounds({
        setup: async () => {
          await t.opening(0, 5000);
          await openCorrection(await t.payA(1000));
          debit.mockClear();
          actual.mockClear();
        },
        first: spend(A, 1000),
        second: () => approveCorrection,
        peerWaits: [true, true],
        verify: async (order, expense, reversal) => {
          const expenseFirst = order === 'free' ? expense.status === 201 : order === 'first';
            // İkisi birden yazılamaz: A'yı eksiye düşüren düzeltme yalnız belge ve ikinci kişiyle yazılır.
            expect([outcome(expense), outcome(reversal)]).toEqual(expenseFirst ? [spent, STALE] : [refused, [201, undefined]]);
            if (expenseFirst) {
              const [{ value }] = [...debit.mock.results, ...actual.mock.results];
              expect([(await value).newBalance, expense.body.newBalance]).toEqual([5000, null]);
            }
            expect(await books()).toEqual({ a: 0, b: 5000, file: 5000, rows: 3 });
        },
      });
      debit.mockRestore();
      actual.mockRestore();
    });

    it('gider ↔ geri alma, dosyada başka avans yok: gider önceyse geri alma 409 ile reddedilir', async () => {
      await rounds({
        setup: async () => {
          await t.opening(0, 0);
          await openCorrection(await t.payA(1000));
        },
        first: spend(A, 600),
        second: () => approveCorrection,
        peerWaits: [true, true],
        verify: async (order, expense, reversal) => {
          const expenseFirst = order === 'free' ? expense.status === 201 : order === 'first';
          expect([outcome(expense), outcome(reversal)]).toEqual(expenseFirst ? [spent, STALE] : [refused, [201, undefined]]);
          expect(await books()).toEqual(expenseFirst ? { a: 400, b: 0, file: 400, rows: 2 } : { a: 0, b: 0, file: 0, rows: 2 });
        },
      });
    });

    it.each(["A'dan B'ye", "B'den A'ya"] as const)('gider ↔ sahip düzeltme (%s): gider eski ya da yeni sahipliği bütün olarak görür', async (direction) => {
      const away = direction === "A'dan B'ye";
      let approval = '';
      let partner = '';
      await rounds({
        setup: async () => {
          await t.addB();
          const id = await t.credit(away ? t.a : t.b, 1000);
          await t.credit(t.b, 5000);
          const owner = await t.db.balanceLedgerOwner.findFirstOrThrow({ where: { balanceLedgerId: id } });
          partner = await t.secondPartner();
          approval = (await t.requestOwner(id, away ? t.b : t.a, { supersedesId: owner.id })).body.officeApprovalRequestId; // talep kayıt yazmaz; yarışan onaydır
        },
        first: spend(A, 1000),
        second: () => () => t.approve(approval, partner),
        peerWaits: [away, false], // düzeltme avans hesabını yazmaz; öne geçtiğinde kilidi hemen bırakır
        verify: async (order, expense, assigned) => {
          const expenseFirst = order === 'free' ? (expense.status === 201) === away : order === 'first';
          const written = expenseFirst === away;
          expect(outcome(expense)).toEqual(written ? spent : refused);
          // R06b A2: gider araya girerse iki kişinin gördüğü etki değişmiştir; onay sahip yazmaz ve A görülmemiş bir eksiye düşmez.
          const stale = away && written;
          expect(outcome(assigned)).toEqual(stale ? [409, 'OFFICE_APPROVAL_REQUEST_STALE'] : [201, undefined]);
          expect(await books()).toEqual({ a: away || written ? 0 : 1000, b: away && !stale ? 6000 : 5000, file: written ? 5000 : 6000, rows: written ? 3 : 2 });
        },
      });
    });

    it.each(['A', 'B'] as const)("A'nın gideri ↔ büronun %s adına karşıladığı masraf: A yalnız kendi adına karşılananı kullanır", async (forClient) => {
      await rounds({
        setup: () => t.opening(400, 5000),
        first: spend(A, 1000),
        second: () => () => t.http.post(t.w.adminId, '/expense-requests', {
          caseId: t.w.caseId, clientId: forClient === 'A' ? t.a : t.b, paidByLawyer: true, idempotencyKey: `k20e-${randomUUID()}`,
          items: [{ type: 'TEBLIGAT', description: 'Sentetik tebligat gideri', amount: 600 }],
        }),
        peerWaits: [false, true],
        verify: async (order, expense, covered) => {
          expect(outcome(covered)).toEqual([201, undefined]);
          const written = forClient === 'A' && (order === 'free' ? expense.status === 201 : order === 'second');
          expect(outcome(expense)).toEqual(written ? spent : refused);
          const total = 1000 - (written ? 1000 : 0);
          expect(await books()).toEqual(forClient === 'A'
            ? { a: total, b: 5000, file: 5000 + total, rows: written ? 4 : 3 }
            : { a: 400, b: 5600, file: 6000, rows: 3 });
        },
      });
    });

    it.each([
      ["dosyada B'nin avansı var: onay önceyse açık yazılır ve karşılama onu kapatır; karşılama önceyse talep eskir", 5000],
      ['dosyada başka avans yok: aynı kural', 0],
    ] as const)('ödeme geri alma ↔ büronun A adına karşıladığı masraf; %s', async (_name, other) => {
      await rounds({
        setup: async () => {
          await t.opening(0, other);
          const paymentId = await t.payA(1000);
          await t.expectSpent('debit', t.a, 600);
          await openCorrection(paymentId);
        },
        first: () => approveCorrection,
        second: () => () => t.http.post(t.w.adminId, '/expense-requests', {
          caseId: t.w.caseId, clientId: t.a, paidByLawyer: true, idempotencyKey: `k20e-${randomUUID()}`,
          items: [{ type: 'TEBLIGAT', description: 'Sentetik tebligat gideri', amount: 600 }],
        }),
        peerWaits: [true, true],
        verify: async (order, reversal, covered) => {
          expect(outcome(covered)).toEqual([201, undefined]);
          const reversed = order === 'free' ? reversal.status === 201 : order === 'first';
          expect(outcome(reversal)).toEqual(reversed ? [201, undefined] : STALE);
          const a = reversed ? 0 : 1000;
          expect(await books()).toEqual({ a, b: other, file: other + a, rows: 3 + (other > 0 ? 1 : 0) + (reversed ? 1 : 0) });
        },
      });
    });

    it("A'nın yeni avansı ↔ A'nın gideri: gider ancak avans önce yazıldıysa geçer", async () => {
      await rounds({
        setup: () => t.opening(0, 5000),
        first: spend(A, 1000),
        second: () => () => t.write('credit', t.a, 1000),
        peerWaits: [false, true],
        verify: async (order, expense, credited) => {
          expect(outcome(credited)).toEqual([201, undefined]);
          const written = order === 'free' ? expense.status === 201 : order === 'second';
          expect(outcome(expense)).toEqual(written ? spent : refused);
          expect(await books()).toEqual(written ? { a: 0, b: 5000, file: 5000, rows: 3 } : { a: 1000, b: 5000, file: 6000, rows: 2 });
        },
      });
    });

    it('geri alma ↔ iptal: ödeme görmüş talep iki sırada da iptal edilmez (karar 19), geri alma yazılır', async () => {
      await rounds({
        setup: async () => {
          await t.opening(0, 5000);
          await openCorrection(await t.payA(1000));
        },
        first: () => approveCorrection,
        second: () => () => cancel(),
        gate: (order) => (order === 'second' ? remainingGate() : advanceGate()), // iptal avans kilidini almaz; ortak kalan kilidinde sıralanır
        peerWaits: [true, false],
        verify: async (_order, reversal, cancelled) => {
          expect([outcome(reversal), outcome(cancelled)]).toEqual([[201, undefined], [400, 'EXPENSE_CANCEL_PAYMENT_HISTORY']]);
          expect((await t.db.expenseRequest.findUniqueOrThrow({ where: { id: t.w.expenseRequestId } })).status).not.toBe('CANCELLED');
          expect(await books()).toEqual({ a: 0, b: 5000, file: 5000, rows: 3 });
        },
      });
    });

    it('aynı ödemenin iki ayrı düzeltme talebi aynı anda onaylanır: tek ters kayıt, öteki talep yazmadan bekler', async () => {
      const approvals: string[] = [];
      await rounds({
        setup: async () => {
          await t.opening(0, 5000);
          const paymentId = await t.payA(1000);
          partner = await t.secondPartner();
          approvals.splice(0, 2, await t.pendingCorrection(paymentId), await t.pendingCorrection(paymentId));
        },
        first: () => () => t.approve(approvals[0], partner),
        second: () => () => t.approve(approvals[1], partner),
        gate: remainingGate, // onayların ilk ortak kilidi
        peerWaits: [true, true],
        verify: async (order, one, two) => {
          const firstWon = order === 'free' ? one.status === 201 : order === 'first';
          expect([outcome(one), outcome(two)]).toEqual(firstWon ? [[201, undefined], STALE] : [STALE, [201, undefined]]);
          expect(await books()).toEqual({ a: 0, b: 5000, file: 5000, rows: 3 });
        },
      });
    });
  });

  describe('sıralı: ödeme geri alma ve iptal', () => {
    it("B'nin ödemesi A'ya gider yazdırmaz; B'nin ödemesi bu yüzden tam geri alınabilir", async () => {
      await t.addB();
      const requestId = await newRequest(t.b);
      const paymentId = await pay(requestId, 1000);
      for (const p of SPEND_PATHS) await t.expectClientRefused(p, t.a, 1000);
      expect(outcome(await reverse(requestId, paymentId))).toEqual([201, undefined]);
      expect(await books()).toEqual({ a: 0, b: 0, file: 0, rows: 2 });
      await t.expectClientRefused('debit', t.b, 1); // geri alınan para harcanamaz
    });

    it("harcanmamış A ödemesinin geri alınması B'nin avansına dokunmaz; B 5.000'inin tamamını kullanır", async () => {
      await t.opening(0, 5000);
      await t.correctPayment(await t.payA(1000));
      expect(await books()).toEqual({ a: 0, b: 5000, file: 5000, rows: 3 });
      await t.expectSpent('expense-actual', t.b, 5000);
    });

    it('A ödemesini harcamış, dosyada başka avans yok: geri alma bugünkü 409 ile reddedilir, hiçbir kayıt değişmez', async () => {
      await t.addB();
      const paymentId = await t.payA(1000);
      await t.expectSpent('debit', t.a, 600);
      const before = await t.snapshot();
      expect(outcome(await t.reversePayment(paymentId))).toEqual([409, FILE_REFUSED]);
      expect(await t.snapshot()).toEqual(before);
      expect(await books()).toEqual({ a: 400, b: 0, file: 400, rows: 2 });
    });

    it("R06b A1: A eksiye yalnız onaylı düzeltmeyle düşer; açık B'ye dağıtılmaz ve B'yi sınırlamaz (soru 11-B)", async () => {
      await t.opening(0, 5000);
      const paymentId = await t.payA(1000);
      await t.expectSpent('expense-actual', t.a, 600);
      expect(outcome(await t.reversePayment(paymentId))).toEqual([409, FILE_REFUSED]);
      expect(await books()).toEqual({ a: 400, b: 5000, file: 5400, rows: 3 });
      await t.correctPayment(paymentId);
      expect(await books()).toEqual({ a: -600, b: 5000, file: 4400, rows: 4 });
      for (const p of SPEND_PATHS) {
        await t.expectClientRefused(p, t.a, 0.01);
        await t.expectClientRefused(p, t.b, 5000.01);
      }
      await t.expectSpent('expense-actual', t.b, 4500); // dosya bakiyesi 4.400'ken
      await t.credit(t.a, 600);
      await t.expectClientRefused('debit', t.a, 0.01);
      await t.expectSpent('debit', t.b, 500);
      expect(await books()).toEqual({ a: 0, b: 0, file: 0, rows: 7 });
    });

    it('ödenmemiş talebin iptali avansa dokunmaz; yazılmış gider ve kalan avans aynen durur', async () => {
      await t.opening(1000, 5000);
      await t.expectSpent('expense-actual', t.a, 400);
      const before = await t.snapshot();
      for (const id of [t.w.expenseRequestId, await newRequest(t.b)]) expect(outcome(await cancel(id))).toEqual([201, undefined]);
      expect(await t.snapshot()).toEqual(before);
      await t.expectClientRefused('debit', t.a, 600.01);
      await t.expectSpent('debit', t.a, 600);
      await t.expectSpent('debit', t.b, 5000);
    });

    it('karar 19: ödeme görmüş talep ödeme dururken de, tümüyle geri alındıktan sonra da iptal edilemez; avans değişmez', async () => {
      await t.addB();
      const requestId = await newRequest(t.b);
      const paymentId = await pay(requestId, 1000);
      const refusedCancel = async () => {
        const before = await t.snapshot();
        expect(outcome(await cancel(requestId))).toEqual([400, 'EXPENSE_CANCEL_PAYMENT_HISTORY']);
        expect(await t.snapshot()).toEqual(before);
      };
      await refusedCancel();
      expect(outcome(await reverse(requestId, paymentId))).toEqual([201, undefined]);
      await refusedCancel();
      expect(await books()).toEqual({ a: 0, b: 0, file: 0, rows: 2 });
    });
  });
});

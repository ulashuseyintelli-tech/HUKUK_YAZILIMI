/**
 * Owner mesajı 27.12.2026, 6. başlık — ortak dosyada para işlemi sürerken yetki değişir: izin iptali, rol değişikliği, onaycı değişikliği,
 * müvekkilin ayrılması, mükerrer ve eşzamanlı istek, yarıda kalan yetki işlemi. TAM kurulum: gerçek AppModule, gerçek oturum jetonu ve
 * PostgreSQL; mali izin kuralı açıktır, bütün izinler ürünün yetki ucundan verilir ve alınır.
 * Kısıtlı kurulum karşılığı: shared-case-authority-lifecycle-f03-restricted-role. Kalemlerin ayrılığı: shared-case-client-separation.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF bu testin kapsamı dışında'); } }));

import { PrismaClient } from '@prisma/client';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { AuditService } from '../../audit/audit.service';
import { SECOND_FINANCE_APPROVER_KEY } from '../second-finance-approver';
import { ClientFinanceWorld, Person } from './client-finance-world.fixture';
import { FINANCE_KEY, permissionApi, Reply, Row, SharedCase } from './shared-case-authority.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('Ortak dosya yetki testi CI ortamında tek kullanımlık TEST_DATABASE_URL ister.');
const dbDescribe = url ? describe : describe.skip;

dbDescribe('Ortak dosyada para işlemi ve yetki değişikliği — tam kurulum (gerçek AppModule + HTTP + PostgreSQL)', () => {
  jest.setTimeout(600_000);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const w = new ClientFinanceWorld(db, url!, false);
  const api = permissionApi(w);
  /** İşlemi yapan kişi: yönetici hesabı + ortak kartı; mali yetki sahibi ya da ikinci mali yetkili değildir. */
  let doer: Person;
  let c: SharedCase;

  const DENIED = [403, 'CLIENT_FINANCE_SCOPE_DENIED'];
  const WRITES = ['ödeme kesinleştirme', 'mahsup', 'masraf ödemesi', 'avans girişi', 'avans çıkışı', 'gerçekleşen gider'] as const;
  const outcome = (res: Reply) => [res.status, res.body.code];
  const ok = async (pending: PromiseLike<Reply>): Promise<Row> => { const res = await pending; expect([res.status, res.body.code]).toEqual([201, undefined]); return res.body; };
  /** Masraf talebinin ödeme ucu izinsiz kişiye talebi hiç göstermez: var olmayan taleple aynı 404. Öteki uçlar açık 403 verir. */
  const unseen = async (name: string, who: Person) => (name !== 'masraf ödemesi' ? DENIED
    : outcome(await w.post(who, '/expense-requests/olmayan-talep/payment', c.payment(1))));
  const see = (who: Person, ...clients: string[]) => Promise.all(clients.map((id) => ok(api.give(w.admin, who, FINANCE_KEY(id)))));
  /** Bağı silinmiş payın sahibi okunamaz: o dosyada yalnız bütün müvekkillere izinli kişi işlem yapar (soru 14-A ölçüsü). */
  const seeEveryone = async (who: Person) => see(who, ...(await db.client.findMany({ where: { tenantId: w.tenantId }, select: { id: true } })).map((row) => row.id));
  const hide = (who: Person, id: string) => ok(api.take(w.admin, who, FINANCE_KEY(id)));

  beforeAll(async () => { await w.start(); doer = await w.person('islemci', 'ADMIN', 'PARTNER', '40000000082'); });
  afterAll(async () => { await w.stop(); await db.$disconnect(); });
  beforeEach(async () => {
    await w.revokeAll();
    await w.appoint(w.admin); // kurulum adımı; gerisi uçtan
    await ok(api.give(w.admin, w.second, SECOND_FINANCE_APPROVER_KEY));
    c = await new SharedCase(w, db).open([w.admin, w.partner, w.second, doer]);
    await see(w.second, c.a, c.b);
    await see(doer, c.a, c.b);
  });
  afterEach(() => jest.restoreAllMocks());

  const ask = async (payout: Row): Promise<string> => {
    const { data } = await ok(w.post(doer, '/client-payouts/request', payout));
    expect(data.status).toBe('PENDING_APPROVAL');
    return data.approvalRequestId;
  };
  const approve = (who: Person, id: string) => w.post(who, `/office-approvals/${id}/approve`, {});
  /** Onaylı 100,11 liralık B ödemesi ve öteki yazımlar, hepsi gönderilmeye hazır. */
  const ready = async () => {
    const payout = c.payout(c.linkB, 100.11);
    const id = await ask(payout);
    await ok(approve(w.second, id));
    return { id, payout, writes: c.writes(id, payout) };
  };
  const outstanding = async (link: string) => {
    const res = await w.get(doer, `/collection-dispositions/case/${c.caseId}/outstanding?caseClientId=${link}`);
    expect(res.status).toBe(200);
    return Number(res.body.data.outstanding ?? res.body.data).toFixed(2);
  };

  it('kurulumdan ödemeye: ortak dosyada iki izin de verilmeden talep açılmaz; talep, onay ve ödeme üç ayrı kişinin işidir', async () => {
    await hide(doer, c.a); await hide(doer, c.b);
    const payout = c.payout(c.linkB, 100.11);
    const request = () => w.post(doer, '/client-payouts/request', payout);
    const before = await c.trace();
    expect(outcome(await request())).toEqual(DENIED);
    await see(doer, c.b);
    expect(outcome(await request())).toEqual(DENIED); // A'nın izni eksik: ortak dosyanın toplamı açılmaz
    expect(await c.trace()).toEqual(before);
    await see(doer, c.a);
    const id = await ask(payout);
    expect((await approve(doer, id)).status).toBeGreaterThanOrEqual(400); // talep eden
    expect((await approve(w.partner, id)).status).toBeGreaterThanOrEqual(400); // mali izni ve onay yetkisi olmayan ortak
    expect((await c.counts()).payouts).toBe(0);
    await ok(approve(w.second, id));
    expect((await c.counts()).payouts).toBe(0);
    await ok(w.post(doer, `/client-payouts/${id}/finalize`, payout));
    expect([await outstanding(c.linkA), await outstanding(c.linkB)]).toEqual(['5000.00', '677.32']);
  });

  describe('yetki iptali işlemin ortasında', () => {
    it.each(WRITES)('%s: B izni geri alınınca hazır işlem yürümez ve iz bırakmaz; izin dönünce aynı istek bir kez yazılır; iptalden sonra tekrarı kaydı vermez', async (name) => {
      const run = (await ready()).writes[name];
      const before = await c.trace();
      await hide(doer, c.b);
      const refused = await run(doer);
      expect(outcome(refused)).toEqual(await unseen(name, doer));
      expect([403, 404]).toContain(refused.status);
      expect(JSON.stringify(refused.body)).not.toMatch(/777[.,]43|666[.,]31|555[.,]27|Ortakb/);
      expect(await c.trace()).toEqual(before);

      await see(doer, c.b);
      await ok(run(doer));
      const once = await c.counts();
      expect(once).not.toEqual({ ...once, ledger: before.ledger.length, payouts: 0, offsets: 0 });
      await ok(run(doer));
      expect(await c.counts()).toEqual(once);

      await hide(doer, c.b);
      const replay = await run(doer);
      expect(replay.body).toEqual(refused.body);
      expect(await c.counts()).toEqual(once);
    });

    it.each(WRITES)('%s: yalnız A izni geri alınınca yalnız B müvekkilinin kaydı olan işlem yürür ve A yı ele vermez; dosya bazlı işlem kapanır', async (name) => {
      const run = (await ready()).writes[name];
      const before = await c.trace();
      await hide(doer, c.a);
      const res = await run(doer);
      if (name === 'masraf ödemesi' || name === 'mahsup') { // bu iki uç kaydın kendi müvekkiline bağlıdır
        expect(outcome(res)).toEqual([201, undefined]);
        expect(JSON.stringify(res.body)).not.toMatch(/(?<![0-9a-z])5000(?![0-9a-z])|1888[.,]54|2443[.,]81|Ortaka/); // 5000 tutar olarak: kayıt kimliğinin içinde de geçebilir
        return;
      }
      expect(outcome(res)).toEqual(DENIED);
      expect(await c.trace()).toEqual(before);
    });

    it('onaycının izni talep ile onay arasında geri alınırsa karar oluşmaz ve talebi göremez; izin dönünce onaylar', async () => {
      const id = await ask(c.payout(c.linkB, 100.11));
      const unseen = await approve(w.partner, 'olmayan-talep');
      await hide(w.second, c.b);
      const before = await c.trace();
      const refused = await approve(w.second, id);
      expect([refused.status, refused.body.message]).toEqual([unseen.status, unseen.body.message]);
      expect((await w.get(w.second, `/office-approvals/${id}`)).status).toBeGreaterThanOrEqual(400);
      expect(await c.trace()).toEqual(before);
      await see(w.second, c.b);
      await ok(approve(w.second, id));
    });
  });

  describe('rol değişikliği işlemin ortasında (aynı oturum jetonu)', () => {
    it.each(WRITES)('%s: görüntüleyici yapılan ya da rütbesi düşen kişi yürütemez; hesabı kapanan 401 alır; rolü dönünce bir kez yazılır', async (name) => {
      const run = (await ready()).writes[name];
      const before = await c.trace();
      const lawyer = (data: object) => db.lawyer.update({ where: { id: doer.lawyerId }, data });
      const user = (data: object) => db.user.update({ where: { id: doer.userId }, data });
      try {
        await user({ role: 'VIEWER' });
        expect((await run(doer)).status).toBe(403);
        await user({ role: 'ADMIN', isActive: false });
        expect((await run(doer)).status).toBe(401);
        await user({ role: 'ADMIN', isActive: true });
        if (name !== 'masraf ödemesi') { // RECORD_EXPENSE_PAYMENT matrisi rütbe aramaz.
          await lawyer({ lawyerRank: 'LAWYER' });
          if (name === 'gerçekleşen gider') await user({ role: 'USER' }); // bu uç rütbeyi değil yönetici rolünü arar
          expect((await run(doer)).status).toBe(403);
        }
        expect(await c.trace()).toEqual(before);
      } finally {
        await user({ role: 'ADMIN', isActive: true });
        await lawyer({ lawyerRank: 'PARTNER' });
      }
      await ok(run(doer));
    });

    it('yönetici rolü verilen kişi mali izin kazanmaz, düşürülen kişi de iznini kendisi geri alamaz', async () => {
      await db.user.update({ where: { id: w.partner.userId }, data: { role: 'ADMIN' } });
      try {
        expect(outcome(await w.post(w.partner, '/client-payouts/request', c.payout(c.linkB, 1)))).toEqual(DENIED);
        expect(outcome(await api.give(w.partner, w.partner, FINANCE_KEY(c.b)))).toEqual([403, 'CLIENT_FINANCE_MANAGER_REQUIRED']);
        await see(w.partner, c.a, c.b);
        await db.user.update({ where: { id: w.partner.userId }, data: { role: 'USER' } });
        expect(outcome(await api.take(w.partner, w.partner, FINANCE_KEY(c.b)))).toEqual([403, 'WORK_SCOPE_ADMIN_REQUIRED']);
      } finally { await db.user.update({ where: { id: w.partner.userId }, data: { role: 'USER' } }); }
    });

    it('ikinci mali yetkili değişince onun onayladığı ödeme yürümez; yeni yetkilinin onayladığı yeni talep yürür, sahibin onayı geçerli kalır', async () => {
      await see(w.admin, c.a, c.b);
      const [old, kept] = [await ready(), c.payout(c.linkB, 50.07)];
      const keptId = await ask(kept);
      await ok(approve(w.admin, keptId));
      await ok(api.take(w.admin, w.second, SECOND_FINANCE_APPROVER_KEY));
      const before = await c.trace();
      const finalize = (id: string, dto: Row) => w.post(doer, `/client-payouts/${id}/finalize`, dto);
      // S2 (owner 31.12.2026): yetkisi biten kişinin yürütülmemiş onayı geçersizleşir, talep yeniden onaya döner
      const reopened = async () => {
        const res = await finalize(old.id, old.payout);
        expect([res.status, res.body.message]).toEqual([400, expect.stringContaining('PENDING_APPROVAL')]);
        expect(await db.officeApprovalRequest.findUniqueOrThrow({ where: { id: old.id }, select: { status: true, approverUserId: true, executionStatus: true } }))
          .toEqual({ status: 'PENDING_APPROVAL', approverUserId: null, executionStatus: 'NOT_RUN' });
      };
      await reopened();
      await ok(api.give(w.admin, w.partner, SECOND_FINANCE_APPROVER_KEY));
      await reopened(); // yeni yetkili atanması eski onayı canlandırmaz
      expect(await c.trace()).toEqual(before);

      await see(w.partner, c.a, c.b);
      const fresh = c.payout(c.linkB, 100.11);
      const freshId = await ask(fresh);
      expect((await approve(w.second, freshId)).status).toBe(403);
      await ok(approve(w.partner, freshId));
      await ok(finalize(freshId, fresh));
      await ok(finalize(keptId, kept));
      expect([await outstanding(c.linkA), await outstanding(c.linkB)]).toEqual(['5000.00', '627.25']);
    });
  });

  describe('ayrılan müvekkil', () => {
    it('B işlem sürerken dosyadan ayrılırsa bekleyen ödeme, mahsup ve avans yazımı durur; A hiçbirinden etkilenmez', async () => {
      const { writes } = await ready();
      await db.caseClient.delete({ where: { id: c.linkB } });
      const before = await c.trace();
      for (const name of ['ödeme kesinleştirme', 'avans girişi', 'avans çıkışı', 'gerçekleşen gider']) expect([name, ...outcome(await writes[name](doer))]).toEqual([name, ...DENIED]);
      expect(await c.trace()).toEqual(before);
      await seeEveryone(doer);
      await seeEveryone(w.second);
      for (const name of ['ödeme kesinleştirme', 'mahsup', 'avans girişi', 'avans çıkışı', 'gerçekleşen gider']) {
        const res = await writes[name](doer);
        expect([name, res.status]).toEqual([name, 400]);
      }
      expect(await c.trace()).toEqual(before);
      expect(await outstanding(c.linkA)).toBe('5000.00');
      const own = c.payout(c.linkA, 5000);
      const id = await ask(own);
      await ok(approve(w.second, id));
      await ok(w.post(doer, `/client-payouts/${id}/finalize`, own));
    });

    it('ayrılmak izni devretmez: yalnız A izni olan kişiye dosya toplamı açılmaz ve B parası değişince yanıtı değişmez; ayrılanın izni yine geri alınabilir', async () => {
      await see(w.partner, c.a, c.b);
      await db.caseClient.delete({ where: { id: c.linkB } });
      expect((await hide(w.partner, c.b)).revoked).toBe(1);
      const answers = async () => {
        const out: Row[] = [];
        for (const path of [
          `/cases/${c.caseId}/balance`, `/cases/${c.caseId}/balance/ledger`, `/cases/${c.caseId}/balance/ownership`, `/cases/${c.caseId}/balance/ownership?clientId=${c.a}`,
          `/collection-dispositions/case/${c.caseId}/outstanding?caseClientId=${c.linkA}`, `/expense-requests/case/${c.caseId}/summary`, `/client-payouts?caseId=${c.caseId}`,
          `/client-statements/case/${c.caseId}`, `/clients/${c.a}/accounting/summary?currency=TRY`, `/clients/${c.b}/accounting/summary?currency=TRY`, `/cases/${c.caseId}`,
        ]) { const { status, body } = await w.get(w.partner, path); out.push({ path, status, body }); }
        return out;
      };
      const before = await answers();
      expect(JSON.stringify(before)).not.toMatch(/777[.,]43|666[.,]31|555[.,]27|2443[.,]81/);
      await ok(w.post(doer, `/expense-requests/${c.expenseB}/payment`, c.payment(222.23)));
      expect(await answers()).toEqual(before);
    });
  });

  describe('ayrılan müvekkilin yalnız dağıtım payı kaldıysa', () => {
    const paths = () => [`/collection-dispositions/case/${c.caseId}`, `/collections/case/${c.caseId}`, `/cases/${c.caseId}`, '/reports/collections'];
    const read = async (path: string) => { const res = await w.get(w.partner, path); return { path, status: res.status, body: JSON.stringify(res.body) }; };
    /** B'nin masraf ve avans izi hiç olmamış gibi (sahip geçmişi silinemez; kurulum için tetikleyici kapalı). */
    const onlyShareLeft = async () => {
      await db.expenseRequest.delete({ where: { id: c.expenseB } });
      await db.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = 'replica'`);
        const rows = await tx.balanceLedgerOwner.findMany({ where: { clientId: c.b, balanceLedger: { caseBalance: { caseId: c.caseId } } }, select: { balanceLedgerId: true } });
        await tx.balanceLedgerOwner.deleteMany({ where: { balanceLedgerId: { in: rows.map((row) => row.balanceLedgerId) } } });
        await tx.balanceLedger.deleteMany({ where: { id: { in: rows.map((row) => row.balanceLedgerId) } } });
        await tx.caseBalance.updateMany({ where: { caseId: c.caseId }, data: { balance: 1888.54 } });
      });
    };

    it('yalnız A izni olan kişiye B payı bağ dururken de kalkınca da açılmaz; payın sahibi okunamadığından dosyayı bütün müvekkillere izinli kişi görür', async () => {
      await onlyShareLeft();
      await see(w.partner, c.a);
      for (const path of paths()) expect((await read(path)).body).not.toMatch(/777[.,]43|5777[.,]43/);
      await db.caseClient.delete({ where: { id: c.linkB } });
      for (const path of paths()) expect((await read(path)).body).not.toMatch(/777[.,]43|5777[.,]43/);
      expect((await read(`/collection-dispositions/case/${c.caseId}`)).status).toBe(403);
      await seeEveryone(w.partner);
      const open = await read(`/collection-dispositions/case/${c.caseId}`);
      expect(open.status).toBe(200);
      expect(open.body).toMatch(/777[.,]43/);
    });

    it('ayrılan müvekkilin dosya ekstresi de iz sayılır: yalnız A izni olan kişi ekstreyi listede ve ayrıntıda görmez', async () => {
      await onlyShareLeft();
      const now = new Date();
      const statement = await db.clientStatement.create({ data: { tenantId: w.tenantId, caseId: c.caseId, clientId: c.b, periodStart: now, periodEnd: now, openingBalance: 0, closingBalance: 777.43, currency: 'TRY', generatedById: w.admin.userId } });
      await db.collectionDispositionLine.deleteMany({ where: { caseClientId: c.linkB } });
      await db.collectionDisposition.deleteMany({ where: { tenantId: w.tenantId, caseClientId: c.linkB } });
      await db.caseClient.delete({ where: { id: c.linkB } });
      await see(w.partner, c.a);
      for (const path of [`/client-statements/case/${c.caseId}`, `/client-statements/${statement.id}`]) {
        const res = await read(path);
        expect([path, res.status]).toEqual([path, 403]);
        expect(res.body).not.toMatch(/777[.,]43/);
      }
    });
  });

  describe('eşzamanlı ve mükerrer', () => {
    it('aynı onaylı ödemeyi iki yetkili aynı anda kesinleştirir: tek ödeme, iki yanıt aynı kayıt', async () => {
      await see(w.admin, c.a, c.b);
      const { id, payout } = await ready();
      const results = await Promise.all([doer, w.admin, doer, w.admin].map((who) => ok(w.post(who, `/client-payouts/${id}/finalize`, payout))));
      expect(new Set(results.map((body) => body.data.payoutId)).size).toBe(1);
      expect(await c.counts()).toMatchObject({ payouts: 1, journals: 1 });
      expect(await outstanding(c.linkB)).toBe('677.32');
    });

    it('aynı ödeme talebi aynı anda dört kez gelir: tek onay talebi; iki kez onaylanan talep tek karardır', async () => {
      const payout = c.payout(c.linkB, 100.11);
      const ids = (await Promise.all(Array.from({ length: 4 }, () => ok(w.post(doer, '/client-payouts/request', payout))))).map((body) => body.data.approvalRequestId);
      expect(new Set(ids).size).toBe(1);
      expect((await c.trace()).approvals).toHaveLength(1);
      const decisions = await Promise.all([approve(w.second, ids[0]), approve(w.second, ids[0])]);
      expect(decisions.map((res) => res.status).sort()[0]).toBe(201);
      expect(await db.auditLog.count({ where: { tenantId: w.tenantId, entityId: ids[0], action: { contains: 'APPROVE' } } })).toBeLessThanOrEqual(1);
      expect((await c.trace()).approvals[0].status).toBe('APPROVED');
    });

    it('izin iptali ile altı yazım aynı anda: her yazım ya bütünüyle olur ya hiç; sunucu hatası yok, A hiç değişmez', async () => {
      const { writes } = await ready();
      const before = await c.trace();
      const [revoked, ...results] = await Promise.all([api.take(w.admin, doer, FINANCE_KEY(c.b)), ...WRITES.map((name) => writes[name](doer))]);
      expect(revoked.status).toBe(201);
      // Düşen koşuda hangi yazımın ne yanıt verdiği görünsün.
      const unexpected = results.flatMap((res, index) => ([201, WRITES[index] === 'masraf ödemesi' ? 404 : 403].includes(res.status) ? [] : [{ name: WRITES[index], status: res.status, body: res.body }]));
      expect(unexpected).toEqual([]);
      const done = (name: (typeof WRITES)[number]) => Number(results[WRITES.indexOf(name)].status === 201);
      const after = await c.trace();
      expect([after.payouts.length, after.allocations.length, after.offsets.length, after.payments.length]).toEqual([done('ödeme kesinleştirme'), done('ödeme kesinleştirme'), done('mahsup'), done('masraf ödemesi')]);
      const cents = (done('masraf ödemesi') * 22223) + (done('avans girişi') * 3319) - (done('avans çıkışı') * 4417) - (done('gerçekleşen gider') * 5513);
      expect(Math.round(Number(after.balance.balance) * 100)).toBe(244381 + cents);
      expect(after.ledger.length - before.ledger.length).toBe(done('masraf ödemesi') + done('avans girişi') + done('avans çıkışı') + done('gerçekleşen gider'));
      expect(after.expenses.find((row: Row) => row.id === c.expenseA)).toEqual(before.expenses.find((row: Row) => row.id === c.expenseA));
      // İptal bittikten sonra hiçbiri yazmaz.
      const end = await c.counts();
      for (const name of WRITES) expect([name, ...outcome(await writes[name](doer))]).toEqual([name, ...(await unseen(name, doer))]);
      expect(await c.counts()).toEqual(end);
    });

    it('aynı izin aynı anda altı kez verilir: tek etkin satır; verme, geri alma ve ret yarışında en çok bir etkin satır kalır ve erişim ona uyar', async () => {
      const key = FINANCE_KEY(c.b);
      await see(w.partner, c.a);
      expect((await Promise.all(Array.from({ length: 6 }, () => api.give(w.admin, w.partner, key)))).map((res) => res.status)).toEqual(Array(6).fill(201));
      expect(await api.active(db, w.partner, key)).toEqual(['ALLOW']);
      for (let round = 0; round < 4; round += 1) {
        const race = await Promise.all([api.give(w.admin, w.partner, key), api.take(w.admin, w.partner, key), api.give(w.admin, w.partner, key, { effect: 'DENY' }), api.take(w.admin, w.partner, key)]);
        expect(race.map((res) => res.status)).toEqual([201, 201, 201, 201]);
        const left = await api.active(db, w.partner, key);
        expect(left.length).toBeLessThanOrEqual(1);
        expect((await w.get(w.partner, `/collection-dispositions/case/${c.caseId}/outstanding?caseClientId=${c.linkB}`)).status).toBe(left[0] === 'ALLOW' ? 200 : 403);
      }
    });
  });

  describe('yarıda kalan yetki işlemi', () => {
    const breakAudit = () => jest.spyOn(AuditService.prototype, 'logInTransaction').mockRejectedValueOnce(new Error('sentetik denetim arızası'));
    it.each([
      ['izin verme', (): Person => w.partner, (): string => FINANCE_KEY(c.b), 'give', []],
      ['izin geri alma', (): Person => doer, (): string => FINANCE_KEY(c.b), 'take', ['ALLOW']],
      ['açık ret yazma', (): Person => doer, (): string => FINANCE_KEY(c.b), 'deny', ['ALLOW']],
      ['ikinci mali yetkiliyi geri alma', (): Person => w.second, (): string => SECOND_FINANCE_APPROVER_KEY, 'take', ['ALLOW']],
    ] as const)('%s: denetim kaydı yazılamazsa eski yetki aynen kalır; yinelenince bir kez işler', async (_name, card, key, action, held) => {
      const run = (): PromiseLike<Reply> => (action === 'take' ? api.take(w.admin, card(), key()) : api.give(w.admin, card(), key(), action === 'deny' ? { effect: 'DENY' } : {}));
      const rows = () => db.permissionGrant.findMany({ where: { tenantId: w.tenantId }, orderBy: { id: 'asc' } });
      const before = await rows();
      const broken = breakAudit();
      expect((await run()).status).toBe(500);
      expect(broken).toHaveBeenCalledTimes(1);
      expect(await rows()).toEqual(before);
      expect(await api.active(db, card(), key())).toEqual(held);
      await ok(run());
      expect(await api.active(db, card(), key())).toEqual(action === 'take' ? [] : [action === 'deny' ? 'DENY' : 'ALLOW']);
    });
  });
});

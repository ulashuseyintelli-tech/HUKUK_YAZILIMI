/**
 * `scripts/f03-rights-r06-ek.sql` (owner izni olmadan çalıştırılmaz): dosyanın KENDİSİ, gerçek AppModule'ün bağlandığı kısıtlı role uygulanır.
 * Dosya olmadan hedef okumalar 403, dosyayla 200; verilen her sütun tek tek geri alınınca bir yanıt düşer (fazla hak yok); defter ve denetim
 * satırı değiştirilemez, silinemez; geri alma listesi rolü başladığı hale döndürür.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('pdf-poppler yok'); } }));

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { resolveTestDatabaseUrl } from '../../../test/test-db-env';
import { ClientFinanceWorld } from '../../modules/work-scope-permission/__tests__/client-finance-world.fixture';
import { seedRestrictedReads } from './f03-rights-r06-ek.fixture';

const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error('F03 ek hak testi CI ortamında onaylı bir TEST_DATABASE_URL ister.');
const describeDb = TEST_DB_URL ? describe : describe.skip;
const sql = (name: string) => readFileSync(resolve(__dirname, `../../../scripts/${name}`), 'utf8');
const PERMISSION = '2027-01-01 sentetik izin';
const LEDGERS = ['LedgerAllocation', 'ExpenseAuditLog', 'AuditLog', 'AccountingJournalEntry', 'AccountingJournalLine', 'BalanceLedger', 'BalanceLedgerOwner', 'AdvanceOffsetSplit', 'ExpensePaymentReversal', 'CollectionFxConversion',
  'DocumentTextApproval', 'OwnerConfirmation'];

describeDb('F03 kısıtlı profil — isteğe bağlı ek hak dosyası', () => {
  const db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
  const w = new ClientFinanceWorld(db, TEST_DB_URL!, true);
  let role: string;
  let seeded: Awaited<ReturnType<typeof seedRestrictedReads>>;
  let appDb: PrismaClient;
  let records: { record(input: object): Promise<{ input: unknown }> };
  let start: string[];
  let undo: string;

  /** Dosya gerçek ayarlarıyla koşar; dönen değer operatörün sakladığı geri alma deyimleridir. */
  const apply = (section: string, { appRole = role, permission = PERMISSION } = {}) => db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT set_config('f03.app_role', ${appRole}, true), set_config('f03.owner_izni', ${permission}, true), set_config('f03.ek_hak_bolum', ${section}, true)`;
    await tx.$executeRawUnsafe(sql('f03-rights-r06-ek.sql'));
    return (await tx.$queryRaw<{ undo: string }[]>`SELECT current_setting('f03.ek_hak_geri_al') AS undo`)[0].undo;
  });
  const release = () => db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT set_config('f03.app_role', ${role}, true)`;
    await tx.$executeRawUnsafe(sql('f03-rights-r06.sql'));
  });
  const run = async (statements: string) => { for (const line of statements.split('\n').filter((row) => row.startsWith('REVOKE '))) await db.$executeRawUnsafe(line); };
  /** Rolün BÜTÜN tablolardaki sütun hakları ile tablo ve sıra hakları, veritabanı kataloğundan. */
  const actual = async () => (await db.$queryRaw<{ item: string }[]>`
    SELECT c.relname || '.' || a.attname || ':' || o.name AS item
      FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('REFERENCES')) o(name)
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm') AND has_column_privilege(${role}, c.oid, a.attnum, o.name)
    UNION ALL SELECT c.relname || ':' || o.name FROM pg_class c CROSS JOIN (VALUES ('DELETE'), ('TRUNCATE'), ('TRIGGER')) o(name)
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm') AND has_table_privilege(${role}, c.oid, o.name)
    UNION ALL SELECT c.relname || ':' || o.name FROM pg_class c CROSS JOIN (VALUES ('USAGE'), ('SELECT'), ('UPDATE')) o(name)
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'S' AND has_sequence_privilege(${role}, c.oid, o.name)`).map((row) => row.item).sort();
  /** Geri alma deyimlerinin adlandırdığı sütunlar: dosyanın verdiğini söylediği hak. */
  const named = (statements: string) => statements.split('\n').filter(Boolean).flatMap((line) => {
    const [, operation, columns, table] = /^REVOKE (\w+) \((.+)\) ON public\."?(\w+)"? FROM /.exec(line) ?? [];
    return operation ? columns.split(', ').map((column) => ({ operation, table, column: column.replace(/"/g, '') })) : [];
  });
  const revokeOne = (right: { operation: string; table: string; column: string }) => db.$executeRawUnsafe(`REVOKE ${right.operation} ("${right.column}") ON public."${right.table}" FROM "${role}"`);
  const grantOne = (right: { operation: string; table: string; column: string }) => db.$executeRawUnsafe(`GRANT ${right.operation} ("${right.column}") ON public."${right.table}" TO "${role}"`);

  const reads = () => [
    `/expense-requests/${seeded.expenseId}/send-closure`, `/expense-requests/${seeded.expenseId}/payments/reversal-options`, `/collections/cover/${seeded.debtCaseId}`, `/reports/case-debt/${seeded.debtCaseId}`,
    `/cases/${seeded.debtCaseId}/finance-summary`, `/cases/${seeded.caseId}/balance/expense-actual-summary`, `/cases/${seeded.caseId}/security-deposits`,
  ];
  const plain = (value: unknown) => JSON.stringify(value).replace(/"\d{4}-\d\d-\d\dT[\d:.]+Z"/g, '"an"');
  const answers = async () => {
    const out: string[] = [];
    for (const path of reads()) { const res = await w.get(w.admin, path); out.push(`${path} ${res.status} ${plain(res.body)}`); }
    const record = await records.record({ tenantId: w.tenantId, caseId: seeded.caseId, hesapGunu: '2026-11-10', amac: 'SENTETIK' }).then((row) => `200 ${plain(row.input)}`, (error: Error) => `HATA ${/permission denied for \w+ \w+/.exec(error.message)?.[0]}`);
    return [...out, `hesap kaydı ${record}`];
  };

  beforeAll(async () => {
    await w.start();
    role = (w as unknown as { f03: { role: string; url: string } }).f03.role;
    appDb = new PrismaClient({ datasources: { db: { url: (w as unknown as { f03: { url: string } }).f03.url } } });
    seeded = await seedRestrictedReads(db, w);
    const { CalculationRecordService } = await import('../../modules/interest-engine/calculation-record/calculation-record.service');
    records = w.app.get(CalculationRecordService, { strict: false }) as never;
    await release();
    start = await actual();
  }, 240_000);
  afterAll(async () => { await appDb?.$disconnect(); await w.stop(); await db.$disconnect(); }, 120_000);

  it('dosyanın başında owner izni şartı yazar; hiçbir betik, paket komutu ya da kaynak onu çalıştırmaz', () => {
    expect(sql('f03-rights-r06-ek.sql').split('\n')[0]).toBe('-- OWNER İZNİ OLMADAN ÇALIŞTIRILMAZ');
    // Çıktı doğrudan çalıştırılacak geri alma dosyasıdır: -q olmadan araya komut adları girer
    expect(sql('f03-rights-r06-ek.sql')).toContain('--   psql -q -v ON_ERROR_STOP=1 -At -o ek-hak-geri-al-<tarih-saat>.sql ');
    for (const file of ['f03-rights-r06.sql', 'f03-guard-v1.sql']) expect(sql(file)).not.toContain('f03-rights-r06-ek');
    expect(readFileSync(resolve(__dirname, '../../../package.json'), 'utf8')).not.toContain('f03-rights-r06-ek');
  });

  it('dosya uygulanmadan hedef okumaların hepsi rolün reddiyle kapalıdır', async () => {
    for (const path of reads()) {
      const res = await w.get(w.admin, path);
      expect([path, res.status, res.body.code]).toEqual([path, 403, 'F03_ROLE_DENIED']);
    }
    expect((await answers()).at(-1)).toBe('hesap kaydı HATA permission denied for table CollectionFxConversion');
  });

  it('izin kaydı, bölüm ya da rol yanlışsa hiçbir hak verilmez', async () => {
    await expect(apply('OKUMA', { permission: '' })).rejects.toThrow('owner izninin tarihi ve kaydı yazılmadı');
    await expect(apply('OKUMA', { permission: 'evet' })).rejects.toThrow('owner izninin tarihi ve kaydı yazılmadı');
    await expect(apply('')).rejects.toThrow('OKUMA ya da OKUMA_VE_YAZMA');
    await expect(apply('HEPSI')).rejects.toThrow('OKUMA ya da OKUMA_VE_YAZMA');
    await expect(apply('OKUMA', { appRole: '' })).rejects.toThrow('veritabanı rolü yazılmadı');
    await expect(apply('OKUMA', { appRole: 'olmayan_rol' })).rejects.toThrow('adında bir rol yok');
    await db.$executeRawUnsafe(`GRANT UPDATE ("amount") ON public."BalanceLedger" TO "${role}"`);
    await expect(apply('OKUMA')).rejects.toThrow('değiştirme ya da silme hakkı var');
    await db.$executeRawUnsafe(`REVOKE UPDATE ("amount") ON public."BalanceLedger" FROM "${role}"`);
    await db.$executeRawUnsafe(`GRANT DELETE ON public."CaseSecurityDeposit" TO "${role}"`);
    await expect(apply('OKUMA')).rejects.toThrow('silme hakkı var');
    await db.$executeRawUnsafe(`REVOKE DELETE ON public."CaseSecurityDeposit" FROM "${role}"`);
    expect(await actual()).toEqual(start);
  });

  it('ek hak yokken tahsilata bağlı olmayan eski ödemeli dosyanın kalan borcu gösterilmez; ek hakla doğru tutar görünür', async () => {
    const { INTEREST_FREE, seedClaimItem } = await import('../../../test/interest-claim-seeds');
    const day = '2026-12-15';
    // 8.000 TL alacak, 1.500 TL eski ödeme: 900'ü asıl alacağa sayılmış; kalanı dağıtılmamış ya da iptal edilmiş masrafa sayılmış. Kalan 7.100
    const seed = async (name: string, cancelled: boolean) => {
      const { id: caseId } = await db.case.create({ data: { tenantId: w.tenantId, fileNumber: `${name}-${w.suffix}`, type: 'GENERAL_EXECUTION', clientId: w.a, createdById: w.admin.userId, currency: 'TRY', caseStatus: 'DERDEST', startDate: new Date('2026-08-01') } as never });
      await db.caseLawyer.create({ data: { caseId, lawyerId: w.admin.lawyerId, casePermissions: { canViewFinance: true } } as never });
      const scope = { tenantId: w.tenantId, caseId };
      const rows = [{ claimItemId: await seedClaimItem(db, scope, 'PRINCIPAL', 8_000, { ...INTEREST_FREE, collectedAmount: 900 }), amount: 900 }];
      if (cancelled) rows.push({ claimItemId: await seedClaimItem(db, scope, 'EXPENSE', 600, { ...INTEREST_FREE, collectedAmount: 600, status: 'CANCELLED' }), amount: 600 });
      await db.ledgerEntry.create({ data: { ...scope, entryType: 'PAYMENT', status: 'CONFIRMED', amount: 1_500, currency: 'TRY', entryDate: new Date('2026-10-01'), allocations: { create: rows.map((row, i) => ({ ...row, allocationOrder: i + 1 })) } } as never });
      return caseId;
    };
    const cases = [await seed('EK-KISMI', false), await seed('EK-IPTAL', true)];
    const debts = async (id: string) => {
      const bodies = await Promise.all([`/cases/${id}/calculation-summary?date=${day}`, `/cases/${id}/finance-summary`, `/interest-engine/case/${id}/balance?asOfDate=${day}`, `/interest-engine/case/${id}/balance/display?asOfDate=${day}`, `/interest-engine/case/${id}/balance/display/shadow-diff?asOfDate=${day}`]
        .map(async (path) => { const res = await w.get(w.admin, path); expect([path, res.status]).toEqual([path, 200]); return JSON.stringify(res.body); }));
      return { wrong: bodies.some((body) => /\b6500(\.0+)?\b/.test(body)), right: bodies.slice(0, 4).every((body) => /\b7100(\.0+)?\b/.test(body)), any: bodies.some((body) => /\b7100(\.0+)?\b/.test(body)) };
    };
    for (const id of cases) expect(await debts(id)).toEqual({ wrong: false, right: false, any: false });
    const back = await apply('OKUMA');
    try {
      for (const id of cases) expect(await debts(id)).toEqual({ wrong: false, right: true, any: true });
    } finally {
      await run(back);
    }
    expect(await actual()).toEqual(start);
  });

  it('OKUMA: hedef okumalar açılır, değişen hak yalnız listelenen okuma sütunlarıdır', async () => {
    undo = await apply('OKUMA');
    const given = named(undo);
    expect(given.every((right) => right.operation === 'SELECT')).toBe(true);
    const now = await actual();
    expect(now.filter((item) => !start.includes(item))).toEqual(given.map((right) => `${right.table}.${right.column}:SELECT`).sort());
    expect(start.filter((item) => !now.includes(item))).toEqual([]);
    // İkinci koşu hak vermez ve boş liste yerine ilk koşunun dosyasının saklanacağını söyler
    expect(undo).toMatch(/^REVOKE /);
    expect(await apply('OKUMA')).toMatch(/^-- Ek haklar daha önce verilmişti; .*O dosyayı saklayın\.\n$/);
    expect(await actual()).toEqual(now);

    for (const path of reads()) expect([path, (await w.get(w.admin, path)).status]).toEqual([path, 200]);
    expect((await w.get(w.admin, reads()[0])).body.sends).toEqual([expect.objectContaining({ state: 'CLOSED', reason: 'Sentetik kapatma' })]);
    expect((await w.get(w.admin, reads()[1])).body.payments).toEqual([
      expect.objectContaining({ originalAmount: '333.17', completedAt: expect.any(String), blockedReason: null }),
      expect.objectContaining({ originalAmount: '777.43', completedAt: null, blockedReason: 'EXPENSE_PAYMENT_CORRECTION_APPROVAL_REQUIRED', correction: { note: expect.stringContaining('Avans tutarı bu kurulumda gösterilmez') } }),
    ]);
    // Owner kararı 52-A: avans tutarı ek hakla da gizlidir (kullanılabilir 3.300,00; düzeltmeden sonra 2.522,57)
    for (const path of [...reads(), `/cases/${seeded.caseId}/balance`]) expect([path, (await w.get(w.admin, path)).text]).toEqual([path, expect.not.stringMatching(/3\.?300[.,]00|2\.?522[.,]57|"(advanceBefore|advanceAfter|openAmount|fileNegative)"/)]);
    // Çevrilmiş ödemenin kur dayanağı rolün gerçek hakkıyla okunur
    const balance = async () => { const { body } = await w.get(w.admin, `/interest-engine/case/${seeded.caseId}/balance?asOfDate=2026-11-10`); return JSON.parse(plain(body)); };
    const withRate = await balance();
    expect(withRate.paymentsInScope).toContainEqual(expect.objectContaining({ amount: 100, currency: 'USD', convertedFrom: expect.objectContaining({ amount: 4200, currency: 'TRY', rate: 42 }) }));
    // Hak yoksa yalnız dayanak düşer; hesaplanan tutarlar aynıdır
    const rate = { operation: 'SELECT', table: 'CollectionFxConversion', column: 'rate' };
    await revokeOne(rate);
    expect(await balance()).toEqual({ ...withRate, paymentsInScope: withRate.paymentsInScope.map(({ convertedFrom: _from, ...row }: Record<string, unknown>) => row) });
    await grantOne(rate);
    // Tahsilat listesi aynı kaydı gösterir; okuduğu sütunlardan biri eksikse liste kapanmaz, yalnız kur kaydı düşer
    const conversion = async () => {
      const { status, body } = await w.get(w.admin, `/cases/${seeded.caseId}/collections`);
      expect(status).toBe(200);
      return body.find((row: { amount: unknown }) => Number(row.amount) === 4200).fxConversion;
    };
    expect(await conversion()).toMatchObject({ debtCurrency: 'USD', rateType: 'DOVIZ_SATIS', rateSource: 'Sentetik kur kaynağı', reversedAt: null });
    for (const right of given.filter(({ table, column }) => table === 'CollectionFxConversion' && ['id', 'collectionId', 'debtAmount', 'debtCurrency', 'allocatedAmount', 'remainderAmount', 'rateType', 'rate', 'rateDate', 'rateSource', 'rateBasis', 'noRateOnPaymentDay', 'reversedAt'].includes(column))) {
      await revokeOne(right);
      expect([right.column, await conversion()]).toEqual([right.column, undefined]);
      await grantOne(right);
    }
    // 60.777,43 TL alacak − mahsup edilmiş iki 9.000 TL tahsilat
    expect((await w.get(w.admin, reads()[3])).body.data.balance.remainingPrincipal).toBe(42777.43);
    expect((await answers()).at(-1)).toMatch(/^hesap kaydı 200 .*"odemeKurlari":\[\{/);
  });

  it('borcu kapanmış dosyada kapanış okuması avansın denetlenemediğini söyler, veri sorunu uydurmaz; gerçek engel varsa onu yazar', async () => {
    const caseId = seeded.debtCaseId;
    const completion = async () => { const { status, body } = await w.get(w.admin, `/collections/check-completion/${caseId}`); expect(status).toBe(200); return body; };
    const item = await db.claimItem.findFirstOrThrow({ where: { caseId, description: 'Sentetik alacak' } });
    const extra = [
      ...['id', 'version'].map((column) => ({ operation: 'SELECT', table: 'BalanceLedgerOwner', column })),
      ...['id', 'tenantId', 'balanceLedgerId', 'freeAmount', 'closedAmount'].map((column) => ({ operation: 'SELECT', table: 'AdvanceOffsetSplit', column })),
    ];
    const before = await actual();
    const advance = await db.caseBalance.findUniqueOrThrow({ where: { caseId } });
    try {
      await db.claimItem.update({ where: { id: item.id }, data: { amount: item.collectedAmount!, originalAmount: item.collectedAmount!, demandedAmount: item.collectedAmount! } });
      const limited = await completion();
      expect(limited).toEqual({ canClose: false, remainingDebt: 0, message: expect.stringContaining('sınırlı kurulumun veritabanı yetkisi avans hareketlerini denetlemeye yetmiyor') });
      expect(limited.message).not.toMatch(/para birimi|okunamayan hareket|[0-9]/);
      // Avans gerçekten tutarsızken de yanıt aynıdır: ne kapatılabilir denir ne avansın durumu sızar
      await db.caseBalance.update({ where: { caseId }, data: { balance: advance.balance.plus(1) } });
      expect(await completion()).toEqual(limited);
      await db.caseBalance.update({ where: { caseId }, data: { balance: advance.balance } });
      // Nedenin gerçekten hak olduğu: eksik haklar verilince aynı dosya kapatılabilir
      for (const right of extra) await grantOne(right);
      expect((await completion()).canClose).toBe(true);
      for (const right of extra) await revokeOne(right);
      // Rolün okuyabildiği gerçek engel, yetki eksiğinin arkasında kalmaz
      const entry = await db.ledgerEntry.findFirstOrThrow({ where: { caseId, entryType: 'PAYMENT', status: 'CONFIRMED', collectionId: { not: null } } });
      const surplus = await db.collectionOverpayment.create({
        data: { tenantId: w.tenantId, caseId, collectionId: entry.collectionId!, sourceLedgerEntryId: entry.id, amount: 77.43, remainingAmount: 77.43, status: 'HELD', currency: 'TRY' } as never,
      });
      const held = await completion();
      await db.collectionOverpayment.delete({ where: { id: surplus.id } });
      expect(held).toMatchObject({ canClose: false, message: expect.stringContaining('borçtan fazla tahsil edilmiş') });
    } finally {
      for (const right of extra) await revokeOne(right);
      await db.caseBalance.update({ where: { caseId }, data: { balance: advance.balance } });
      await db.claimItem.update({ where: { id: item.id }, data: { amount: item.amount, originalAmount: item.originalAmount, demandedAmount: item.demandedAmount } });
    }
    expect(await actual()).toEqual(before);
  });

  it('fazla hak yok: verilen her sütun tek başına geri alınınca en az bir hedef yanıt değişir', async () => {
    const full = await answers();
    expect(await answers()).toEqual(full);
    const unused: string[] = [];
    for (const right of named(undo)) {
      await revokeOne(right);
      const now = await answers();
      if (now.every((answer, i) => answer === full[i])) unused.push(`${right.table}.${right.column}`);
      await grantOne(right);
    }
    expect(unused).toEqual([]);
  }, 300_000);

  it('uygulama rolü hiçbir defter ve denetim satırını değiştiremez, silemez', async () => {
    const rights = await actual();
    for (const table of LEDGERS) {
      expect(rights.filter((item) => item.startsWith(`${table}.`) && item.endsWith(':UPDATE'))).toEqual([]);
      await expect(appDb.$executeRawUnsafe(`UPDATE public."${table}" SET "id" = "id"`)).rejects.toThrow(/permission denied/);
      await expect(appDb.$executeRawUnsafe(`DELETE FROM public."${table}"`)).rejects.toThrow(/permission denied/);
    }
    // Okuma bölümü kapalı tabloların yazmasını da açmaz
    expect(rights.filter((item) => /^(OfficeLoss|UnownedExpense|UnownedExpenseTransfer|TaskServiceDateWarning|rate_source_document)[.:]/.test(item))).toEqual([]);
    expect(rights.filter((item) => /^(CaseSecurityDeposit|CollectionFxConversion|AdvanceOffsetSplit|OwnerConfirmation)\..*:(INSERT|UPDATE)$/.test(item))).toEqual([]);
  });

  it('OKUMA_VE_YAZMA: metin onayı, takvim onayı ve teminat kaydı rolde çalışır; her hak gereklidir; ekranın kapısı yine kapalıdır', async () => {
    await w.appoint(w.admin, w.second);
    const { DocumentTextApprovalService } = await import('../../modules/template-engine/document-text-approval.service');
    const { CaseSecurityDepositService } = await import('../../modules/case-security-deposit/case-security-deposit.service');
    const texts = w.app.get(DocumentTextApprovalService, { strict: false });
    const deposits = w.app.get(CaseSecurityDepositService, { strict: false });
    const actor = w.admin.userId;
    const text = (await texts.list(w.tenantId, actor)).metinler[0];
    let approve = true;
    const writeText = async () => {
      await texts.decide(w.tenantId, actor, text.anahtar, { surum: text.surum, ozet: text.ozet, karar: approve ? 'ONAY' : 'GERI_ALMA', not: 'Sentetik not' });
      approve = !approve;
    };
    // Servisin kendisi bu profilde 409 verir; burada yalnız veritabanı hakkı ölçülür
    const writeCalendar = () => appDb.ownerConfirmation.create({ data: { tenantId: w.tenantId, subject: 'CALENDAR:2027', contentHash: 'sentetik', content: {}, decision: 'CONFIRMED', note: 'Sentetik', decidedById: actor } });
    const writeDeposit = async () => {
      const row = await deposits.create(w.tenantId, seeded.caseId, actor, { basis: 'STAY_OF_EXECUTION', form: 'CASH', amount: 777.43, currency: 'TRY', depositedAt: '2026-11-02', depositorName: 'Sentetik', heldBy: 'Sentetik daire', documentNo: 'S-1', notes: 'Sentetik' } as never);
      return deposits.close(w.tenantId, seeded.caseId, row.id, actor, { outcome: 'RETURNED', closedAt: '2026-11-03', reason: 'Sentetik iade' } as never);
    };
    const writes = { DocumentTextApproval: writeText, OwnerConfirmation: writeCalendar, CaseSecurityDeposit: writeDeposit } as Record<string, () => Promise<unknown>>;
    for (const write of Object.values(writes)) await expect(write()).rejects.toThrow(/permission denied/);

    const before = await actual();
    const extra = await apply('OKUMA_VE_YAZMA');
    expect(extra).toMatch(/^-- Ek haklar daha önce verilmişti;.*\nREVOKE /);
    const given = named(extra);
    expect((await actual()).filter((item) => !before.includes(item))).toEqual([...given.map((right) => `${right.table}.${right.column}:${right.operation}`), 'OwnerConfirmation_sequence_seq:USAGE'].sort());
    expect([...new Set(given.map((right) => `${right.operation} ${right.table}`))].sort()).toEqual([
      'INSERT CaseSecurityDeposit', 'INSERT DocumentTextApproval', 'INSERT OwnerConfirmation', 'SELECT OwnerConfirmation', 'UPDATE CaseSecurityDeposit',
    ]);
    for (const write of Object.values(writes)) await write();

    const unused: string[] = [];
    for (const right of given) {
      await revokeOne(right);
      if (await writes[right.table]().then(() => true, (error: Error) => { if (!/permission denied/.test(error.message)) throw error; return false; })) unused.push(`${right.operation} ${right.table}.${right.column}`);
      await grantOne(right);
    }
    expect(unused).toEqual([]);

    for (const [path, body] of [
      [`/document-texts/${text.anahtar}/karar`, { surum: text.surum, ozet: text.ozet, karar: 'ONAY' }],
      ['/owner-confirmations', { subject: 'CALENDAR:2027', contentHash: 'x', decision: 'CONFIRMED' }],
      [`/cases/${seeded.caseId}/security-deposits`, {}],
    ] as const) {
      const res = await w.post(w.admin, path, body);
      expect([path, res.status, res.body.code]).toEqual([path, 403, 'F03_READ_ONLY']);
    }
    undo += extra;
  }, 120_000);

  it('geri alma deyimleri rolü başladığı hale döndürür; r06 dosyası ek haklar dururken durur, sonra yeniden çalışır', async () => {
    await expect(release()).rejects.toThrow('bu profilde kapalı olan');
    await run(undo);
    expect(await actual()).toEqual(start);
    await release();
    expect(await actual()).toEqual(start);
    expect((await w.get(w.admin, reads()[0])).body.code).toBe('F03_ROLE_DENIED');
  });
});

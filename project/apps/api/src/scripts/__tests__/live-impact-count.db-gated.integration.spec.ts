import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { sentetikOranYaz } from '../../../test/sentetik-oran-satirlari';
import { resolveTestDatabaseUrl } from '../../../test/test-db-env';
import { hasUnsettledReversal } from '../../modules/interest-engine/orchestration/accrued-interest-coverage';
import { diffRateTable } from '../../modules/interest-engine/rates/rate-table-diff';
import { RATE_ROW_SELECT, toStoredRateRow } from '../../modules/interest-engine/rates/rate-schedule-reader';
import { verifiedRateCatalog } from '../../modules/interest-engine/rates/verified-rate-catalog';
import { InterestTypeCode } from '../../modules/interest-engine/types/domain.types';
import { assembleClaimBuckets } from '../../modules/interest-engine/assembler/claim-bucket-assembler';
import { closedContractPeriod } from '../../modules/interest-engine/calc-prep/rate-coverage';
import { filingDayOf, toClaimItemInput, toISO } from '../../modules/interest-engine/orchestration/claim-item-input';
import { judgmentFeeTypeUnconfirmed } from '../../modules/interest-engine/orchestration/judgment-item-warnings';
import { checkPrincipalRecords } from '../../modules/interest-engine/orchestration/principal-record-check';
import { splitRecordedInterest } from '../../modules/interest-engine/orchestration/recorded-interest';
import { cardClaimConflict } from '../../modules/template-engine/card-claim-conflict';
import { countSql, liveImpactCountItems } from '../live-impact-count.core';

/** S4, S14, S51 ve karar 70: sayım sorguları gerçek PostgreSQL'de, sentetik kayıtla. Başka testlerin kaydı sonucu bozmasın diye fark ölçülür. */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error('Live impact count requires TEST_DATABASE_URL in CI.');
const describeDb = TEST_DB_URL ? describe : describe.skip;

type Counts = Record<string, Record<string, number>>;

describeDb('canlı etki sayımı — sentetik kayıtla beklenen sayılar', () => {
  jest.setTimeout(180_000);
  let db: PrismaClient;
  let before: Counts;
  let after: Counts;
  const suffix = randomUUID().slice(0, 8);
  const tenantId = `test-sayim-${suffix}`;
  let officeId: string;
  let sequence = 0;
  const mkCase = async (data: object = {}) =>
    (await db.case.create({ data: { tenantId, fileNumber: `SAYIM-${suffix}-${++sequence}`, type: 'GENERAL_EXECUTION', ...data } as never })).id;
  const mkClient = async (data: object = {}) => (await db.client.create({ data: { tenantId, type: 'INDIVIDUAL', ...data } as never })).id;

  /** Sorgu salt okunur işlemde koşar: yazan bir sorgu burada düşer. */
  const count = async (): Promise<Counts> => {
    const result: Counts = {};
    for (const item of liveImpactCountItems()) {
      const rows = await db.$transaction(async (tx) => {
        await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
        return tx.$queryRawUnsafe<Array<{ kalem: string; olcut: string; adet: bigint }>>(countSql(item));
      });
      expect(rows.map((row) => row.olcut)).toEqual(item.measures.map(([label]) => label));
      result[item.key] = Object.fromEntries(rows.map((row) => [row.olcut, Number(row.adet)]));
    }
    return result;
  };
  /** Yalnız bu testin eklediği; sıfır olan ölçütler de yazılır. */
  const added = (key: string) => Object.fromEntries(Object.entries(after[key]).map(([label, value]) => [label, value - before[key][label]]));

  const item = (caseId: string, data: object = {}) =>
    db.claimItem.create({ data: { tenantId, caseId, itemType: 'PRINCIPAL', originalAmount: 777.43, demandedAmount: 777.43, amount: 777.43, ...data } as never });
  const collection = (caseId: string, data: object = {}) =>
    db.collection.create({ data: { tenantId, caseId, amount: 777.43, type: 'TAHSILAT', date: new Date('2026-03-02T09:00:00Z'), idempotencyKey: randomUUID(), ...data } as never });
  const payment = (caseId: string, collectionId: string | null, data: object = {}) =>
    db.ledgerEntry.create({ data: { tenantId, caseId, collectionId, entryType: 'PAYMENT', amount: 777.43, ...data } as never });
  const allocate = (ledgerEntryId: string, claimItemId: string, amount: number) => db.ledgerAllocation.create({ data: { ledgerEntryId, claimItemId, amount, allocationOrder: 1 } });

  let settledCase: string;
  let unsettledCase: string;

  async function seedRates() {
    const row = (interestType: string, validFrom: string, validTo: string | null, annualRate: number, extra: object = {}) =>
      sentetikOranYaz(db, { data: { tenantId: officeId, interestType, validFrom: new Date(validFrom), validTo: validTo ? new Date(validTo) : null, annualRate, source: 'TCMB', versionHash: randomUUID(), ...extra } });
    const verified = { status: 'DOGRULANDI', verifiedAt: new Date('2026-12-27'), sourceUrl: 'https://example.test/oran', approvedById: 'sayim-onaylayan' };
    const A = InterestTypeCode.COMMERCIAL_AVANS_3095_2_2;
    const wrong = await row(A, '2024-01-01', '2024-06-30', 0.5); // resmî 44,25
    await row(A, '2024-07-01', '2024-12-31', 0.5175, verified);
    await row(A, '2025-01-01', '2025-06-30', 0.4925); // oran doğru, doğrulama yok
    await row(A, '2025-07-01', null, 0.4425); // 31.12.2025'e kadar doğru; sonraki satır 2026'da başlar
    await row(A, '2026-01-01', '2026-12-31', 0.3975, { ...verified, approvedById: null }); // doğrulanmış ama onaylanmamış: hesaba girmez (S3-B)
    await row(A, '2023-01-01', '2023-06-30', 0.99, { status: 'YERINE_GECILDI' }); // hesaba girmez, sayılmaz
    await row(InterestTypeCode.TTK_1530, '2024-01-01', '2024-12-31', 0.45); // resmî 48
    await row(InterestTypeCode.TTK_1530, '2012-07-01', '2012-12-31', 0.15); // doğrulanmış oran yok
    const caseId = await mkCase();
    for (const rateId of [wrong.id, 'baska-satir']) {
      await db.interestCalculationLog.create({ data: {
        tenantId: officeId, caseId, asOfDate: new Date('2024-05-01'), requestJson: {}, resultJson: {}, totalInterest: 1, totalDue: 1,
        segments: { create: { principalItemId: 'x', periodStart: new Date('2024-01-01'), periodEnd: new Date('2024-05-01'), days: 121, rate: 0.5, rateId, principal: 100, segmentInterest: 1 } },
      } as never });
    }
  }

  async function seedBalances() {
    const [m1, m2] = [await mkClient(), await mkClient()];
    const account = async (balance: number, rows: object[], clients = [m1]) => {
      const caseId = await mkCase({ clientId: clients[0] });
      for (const clientId of clients) await db.caseClient.create({ data: { caseId, clientId } });
      await db.caseBalance.create({ data: { tenantId, caseId, balance, ledger: { create: rows.map((entry) => ({ tenantId, type: 'CREDIT', source: 'manual_adjust', amount: 100, ...entry })) } } as never });
    };
    await account(100, [{}]);
    await account(60, [{}], [m1, m2]); // düşük, iki müvekkilli
    await account(130, [{}]); // yüksek
    await account(100, [{}, { currency: 'USD', amount: 5 }]); // karışık
    await account(100, [{}, { amount: 40, source: 'disposition_line:x' }]); // dağıtımın mahsubu avans toplamına girmez
  }

  async function seedPayments() {
    // Doğru işlenmiş ödeme
    const ok = await mkCase();
    const okItem = await item(ok, { collectedAmount: 777.43 });
    await allocate((await payment(ok, (await collection(ok)).id)).id, okItem.id, 777.43);
    // Doğru geri alınmış ödeme: ters kaydın kalem satırı var
    settledCase = await mkCase();
    const settledItem = await item(settledCase);
    const settled = await payment(settledCase, (await collection(settledCase, { status: 'CANCELLED' })).id);
    await allocate(settled.id, settledItem.id, 777.43);
    const settledReverse = await db.ledgerEntry.create({ data: { tenantId, caseId: settledCase, entryType: 'REVERSAL', amount: -777.43, reversesLedgerEntryId: settled.id } });
    await allocate(settledReverse.id, settledItem.id, -777.43);
    // Karar 70: ters kaydın kalem satırı yok
    unsettledCase = await mkCase();
    const unsettledItem = await item(unsettledCase);
    const unsettled = await payment(unsettledCase, (await collection(unsettledCase, { status: 'CANCELLED' })).id);
    await allocate(unsettled.id, unsettledItem.id, 777.43);
    await db.ledgerEntry.create({ data: { tenantId, caseId: unsettledCase, entryType: 'REVERSAL', amount: -777.43, reversesLedgerEntryId: unsettled.id } });
    // İptal edilmiş tahsilatın defter ödemesi ve dağıtımı duruyor
    const stale = await mkCase();
    const staleItem = await item(stale, { collectedAmount: 777.43 });
    const cancelled = await collection(stale, { status: 'CANCELLED' });
    await allocate((await payment(stale, cancelled.id)).id, staleItem.id, 777.43);
    await db.collectionDisposition.create({ data: { tenantId, caseId: stale, collectionId: cancelled.id, beneficiaryScope: 'SINGLE_CASE_CLIENT', totalAmount: 777.43, status: 'POSTED' } });
    // Eski tahsilat: defterli dosyada (borçtan düşülmez), deftersiz dosyada, dövizle, çevrilmiş dosyada, bekletilen, kapalı dosyada
    await collection(ok, { amount: 45.37 });
    await collection(await mkCase());
    await collection(await mkCase({ status: 'CLOSED' }), { currency: 'USD' });
    await collection(await mkCase({ currency: 'USD', fxClaimForm: 'TAKIP_TARIHI_KURU' }), { currency: 'USD' });
    const held = await mkCase();
    const heldRow = await collection(held);
    await db.collectionAllocationHold.create({ data: { tenantId, caseId: held, collectionId: heldRow.id, amount: 777.43, holdReason: 'ON_BEHALF_DEBTOR_REQUIRED' } });
    // Eksik mahsup: hiç, kısmen, fazla; fazla ödeme kaydı olan tam sayılır
    const none = await mkCase();
    await payment(none, (await collection(none)).id);
    const part = await mkCase();
    const partItem = await item(part, { collectedAmount: 700 });
    await allocate((await payment(part, (await collection(part)).id)).id, partItem.id, 700);
    const over = await mkCase();
    const overItem = await item(over, { collectedAmount: 800 });
    await allocate((await payment(over, (await collection(over)).id)).id, overItem.id, 800);
    const surplus = await mkCase();
    const surplusItem = await item(surplus, { collectedAmount: 700 });
    const surplusRow = await collection(surplus);
    const surplusEntry = await payment(surplus, surplusRow.id);
    await allocate(surplusEntry.id, surplusItem.id, 700);
    await db.collectionOverpayment.create({ data: { tenantId, caseId: surplus, collectionId: surplusRow.id, sourceLedgerEntryId: surplusEntry.id, amount: 77.43, remainingAmount: 77.43 } });
  }

  async function seedClients() {
    const [numbered, other] = [await mkClient({ tckn: '00000000000' }), await mkClient()];
    await mkCase({ clientId: numbered });
    await db.caseClient.create({ data: { caseId: await mkCase({ clientId: other, status: 'CLOSED' }), clientId: await mkClient() } });
  }

  async function seedNotices() {
    const caseId = await mkCase();
    const link = async (type: string) => {
      const debtorId = (await db.debtor.create({ data: { tenantId, type, name: 'Sentetik Borçlu' } as never })).id;
      return { debtorId, id: (await db.caseDebtor.create({ data: { caseId, debtorId } })).id };
    };
    const [person, company] = [await link('INDIVIDUAL'), await link('COMPANY')];
    const address = async (decision: string | null) =>
      (await db.debtorAddress.create({ data: { debtorId: person.debtorId, type: 'MERNIS', street: `Örnek ${randomUUID()}`, city: 'Ankara', tk21_2Eligibility: decision } })).id;
    const day = new Date('2026-04-06T09:00:00Z');
    const notice = (data: object) => db.tebligat.create({ data: {
      tenantId, caseId, caseDebtorId: person.id, tebligatType: 'ODEME_EMRI', addressType: 'MERNIS', addressText: 'x', recipientName: 'x', channel: 'PTT',
      status: 'MUHTARLIGA_BIRAKILDI', tk21Type: 'TK_21_2', ilanDate: day, tebligSayilmaDate: day, ...data,
    } as never });
    await notice({ addressId: await address('APPLICABLE') }); // sorunsuz
    await notice({ addressId: await address('NOT_APPLICABLE') });
    await notice({ addressId: await address(null), tebligSayilmaDate: new Date('2026-04-21T09:00:00Z') }); // eski "+15 gün"
    await notice({ caseDebtorId: company.id });
    await notice({ caseDebtorId: null });
    await notice({ tk21Type: 'TK_21_1', tebligSayilmaDate: null });
    // Türkiye saatiyle aynı gün, UTC'de farklı gün: fark sayılmaz
    await notice({ tk21Type: 'TK_21_1', ilanDate: new Date('2026-04-05T22:00:00Z') });
    // Usulsüz tebliğde gün, muhatabın beyanıdır; yapıştırma günüyle karşılaştırılmaz
    await notice({ tk21Type: 'TK_21_1', tebligSayilmaDate: new Date('2026-05-04T09:00:00Z'), metadata: { service: { irregular: { declaredDay: '2026-05-04' } } } });
    await notice({ status: 'IPTAL', caseDebtorId: company.id });
  }

  async function seedInterest() {
    const declared = { interestAccrualStatus: 'NO_INTEREST', noInterestReason: 'sentetik', noInterestConfirmedById: 'x', noInterestConfirmedAt: new Date() };
    const caseId = await mkCase();
    await item(caseId, declared);
    await item(caseId, { ...declared, interestRate: 24 });
    await item(caseId, { ...declared, noInterestReason: ' ' });
    await item(caseId, { ...declared, interestType: 'YASAL', status: 'CANCELLED' });
    await item(caseId, { interestAccrualStatus: 'ACCRUES', interestType: 'YASAL' });
    await item(await mkCase({ status: 'CLOSED' }), { ...declared, itemType: 'EXPENSE', interestStartDate: new Date() });
    const due = { type: 'PRINCIPAL', amount: 100, dueDate: new Date() };
    await db.due.create({ data: { caseId, ...due, accruesInterest: false, interestRate: 24 } as never });
    await db.due.create({ data: { caseId, ...due, accruesInterest: false } as never });
    await db.due.create({ data: { caseId, ...due, interestRate: 24 } as never });
  }

  const stopCases: string[] = [];
  async function seedStoppedInterest() {
    const filed = { caseDate: new Date('2026-03-02T09:00:00Z') };
    const start = { interestStartDate: new Date('2026-01-05T00:00:00Z') };
    const open = async (items: object[], data: object = {}) => {
      const caseId = await mkCase({ ...filed, principalAmount: 777.43, ...data });
      stopCases.push(caseId);
      for (const row of items) await item(caseId, { interestAccrualStatus: 'ACCRUES', ...row });
      return caseId;
    };
    const legal = { interestTypeCode: 'LEGAL_3095', ...start };
    const rate = (kind: string, validFrom: string, validTo: string | null) => ({ kind, currency: 'TRY', validFrom, validTo, annualRatePercent: 45.37, sourceReference: 'sentetik sözleşme m.7' });
    const contract = (...rows: object[]) => ({ interestTypeCode: 'CONTRACTUAL', interestStartDateProvenance: 'DOCUMENT_DUE_DATE', ...start, interestRateSchedule: rows });
    // 1. Takip öncesi başlangıç: yalnız dayanağı yazılmamış olan, işlemiş faiz kaydı bulunmayan alacak durur
    await open([legal]);
    await open([{ ...legal, interestStartDateProvenance: 'DOCUMENT_DUE_DATE' }]);
    await open([{ ...legal, interestStartDate: filed.caseDate }]);
    await open([legal, { itemType: 'PRE_INTEREST', interestAccrualStatus: 'UNKNOWN', demandedAmount: 45.37 }]);
    await open([start], { type: 'BOND', interestType: 'TICARI' }); // tür dosya kartından, başlangıç kalemden
    await open([{}], { interestType: 'YASAL', ...start }); // ikisi de karttan
    await open([{}, { itemType: 'INTEREST', demandedAmount: 0, ...legal }]); // ikisi de faiz kaydından
    await open([{ ...legal, status: 'CANCELLED' }]);
    // 2. TTK 1530: koşul kaydı yok / var
    const ttk = { interestTypeCode: 'TTK_1530', interestStartDate: new Date('2026-04-06T00:00:00Z') };
    await open([ttk], { status: 'CLOSED' });
    await open([{ ...ttk, ttk1530Terms: { commercialEnterprises: true, creditorPerformed: true, subject: 'MAL', basis: 'ODEME_SURESI', basisDate: '2026-04-05', sourceReference: 'sentetik fatura' } }]);
    // 3. İlam fer'isi
    const fee = { itemType: 'YARGILAMA_GIDERI', interestTypeCode: 'COMMERCIAL_AVANS_3095_2_2', interestStartDate: filed.caseDate };
    const calm = { ...legal, interestStartDate: filed.caseDate };
    await open([calm, fee, { ...fee, itemType: 'ATTORNEY_FEE', attorneyFeeBasis: 'JUDGMENT_AWARDED' }]);
    await open([calm, { ...fee, judgmentInterestSource: 'hüküm 3. bent' }, { ...fee, interestTypeCode: 'LEGAL_3095' }, { ...fee, itemType: 'ATTORNEY_FEE', attorneyFeeBasis: 'ENFORCEMENT_TARIFF' }]);
    // 4. Akdi ve temerrüt dönemi: çakışan (aynı gün), ardışık, akdisi açık uçlu
    await open([contract(rate('AKDI', '2026-01-01', '2026-02-10'), rate('TEMERRUT', '2026-02-10', null))]);
    await open([contract(rate('AKDI', '2026-01-01', '2026-02-10'), rate('TEMERRUT', '2026-02-11', null))]);
    await open([contract(rate('AKDI', '2026-01-01', null), rate('TEMERRUT', '2026-02-11', null))]);
    // 5. AKDI-05: bitişi yazılı akdi dönem; açık uçlu ya da temerrütlü çizelge bu grupta değildir
    const agreed = (...rows: object[]) => ({ ...legal, interestStartDateProvenance: 'DOCUMENT_DUE_DATE', interestRateSchedule: rows });
    await open([agreed(rate('AKDI', '2026-01-01', '2026-02-10'))]);
    await open([agreed(rate('AKDI', '2026-01-01', null))]);
    await open([agreed(rate('AKDI', '2026-01-01', '2026-02-10'), rate('TEMERRUT', '2026-02-11', null))]);
    await open([agreed(rate('AKDI', '2025-01-01', '2025-02-10'))]); // faiz başlamadan bitmiş
  }

  const cardCases: string[] = [];
  async function seedCards() {
    const explicit = { metadata: { interestTypeSource: 'REQUEST_EXPLICIT' } };
    const open = async (data: object, items: object[], dues: object[] = []) => {
      const caseId = await mkCase({ principalAmount: 777.43, ...data });
      cardCases.push(caseId);
      const ids: string[] = [];
      for (const due of dues) ids.push((await db.due.create({ data: { caseId, type: 'PRINCIPAL', amount: 777.43, dueDate: new Date('2026-01-05'), ...due } as never })).id);
      for (const { due, ...row } of items as Array<{ due?: number }>) await item(caseId, { interestStartDate: new Date('2027-01-05'), interestTypeCode: 'LEGAL_3095', ...(due === undefined ? {} : { metadata: { dueSync: { sourceDueId: ids[due] } } }), ...row });
    };
    await open({}, [{}]); // eşit
    await open({ status: 'CLOSED' }, [{ demandedAmount: 700, amount: 700 }]); // farklı
    await open({}, [{ demandedAmount: 700 }]); // kalemin kendi tutarı farkı açıklar
    await open({}, [{ demandedAmount: 700, amount: 700 }, { demandedAmount: 77.43, amount: 77.43, status: 'WAIVED' }]); // feragat açıklar
    await open({}, [{}, { demandedAmount: 45.37, amount: 45.37, due: 0 }], [{ type: 'KIRA', amount: 45.37 }]); // kira karta toplanmaz
    await open({}, [{}, { demandedAmount: 45.37, amount: 45.37, currency: 'USD' }]); // başka para birimi
    await open({}, [], [{ amount: 700 }]); // kalemsiz dosyada satır karşılaştırılır
    await open({}, []); // alacak kaydı yok: başka kapı karar verir
    await open({ principalAmount: null }, [{}]);
    await open({ interestType: 'TICARI', ...explicit }, [{}]); // tür farklı
    await open({ interestType: 'TICARI' }, [{}]); // kart türü açıkça seçilmemiş
    await open({ interestType: 'TICARI', ...explicit }, [{}, { demandedAmount: 0, amount: 0, interestTypeCode: 'TTK_1530' }, { itemType: 'EXPENSE', interestTypeCode: 'TTK_1530' }]); // yalnız sıfır tutar / masraf uyar: tür yine farklı
    await open({ interestType: 'SABIT', ...explicit }, [{}, { demandedAmount: 0.01, amount: 0.01, interestTypeCode: 'CONTRACTUAL' }], []); // tutar farklı, tür uyar
    await open({ interestType: 'TICARI', ...explicit }, [{ interestTypeCode: 'MEVDUAT_TL_BANKALARCA' }]); // kartta karşılığı yok
    await open({ interestType: 'TICARI', currency: 'USD', ...explicit }, [{ currency: 'USD' }]); // dövizli dosyada karşılaştırılmaz
    await open({ interestType: 'YASAL', ...explicit }, [], [{ interestType: 'OZEL' }]); // satırda sözleşme oranı
  }

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.tenant.create({ data: { id: tenantId, name: tenantId, slug: tenantId } });
    officeId = (await db.office.create({ data: { tenantId, name: 'Sentetik Büro' } as never })).id;
    before = await count();
    for (const seed of [seedRates, seedBalances, seedPayments, seedClients, seedNotices, seedInterest, seedStoppedInterest, seedCards]) await seed();
    after = await count();
  });

  afterAll(async () => {
    await db?.interestCalculationLog.deleteMany({ where: { tenantId: officeId } });
    await db?.rateSchedule.deleteMany({ where: { tenantId: officeId } });
    await db?.case.deleteMany({ where: { tenantId } });
    await db?.debtor.deleteMany({ where: { tenantId } });
    await db?.client.deleteMany({ where: { tenantId } });
    await db?.office.deleteMany({ where: { tenantId } });
    await db?.tenant.deleteMany({ where: { id: tenantId } });
    await db?.$disconnect();
  });

  it('S4: yanlış oranı döneminde sayar; yerine geçilmiş satır ve doğrulanmış satır sorun sayılmaz', async () => {
    expect(added('ORAN')).toMatchObject({
      'avans: kayıtlı satır': 5,
      'avans: kendi döneminde resmî orandan farklı': 1,
      'avans: yeni sürümün "oranı farklı" saydığı': 2, // bitişi yazılmamış satır 2026'ya da uzar
      'avans: oranı aynı, doğrulama / onay bilgisi ya da bitişi yok': 2,
      'avans: dönemi için doğrulanmış oran yok': 0,
      'kanuni faiz: kayıtlı satır': 0,
      'TTK 1530: kendi döneminde resmî orandan farklı': 1,
      'TTK 1530: dönemi için doğrulanmış oran yok': 1,
      'farklı satırı olan büro': 1,
    });
    expect(Object.values(added('ORAN_HESAP'))).toEqual([2, 1, 1]);
  });

  it('S4: satır sorunları ürünün kendi karşılaştırmasıyla (diffRateTable) aynı sayıdadır', async () => {
    for (const [type, name] of [[InterestTypeCode.COMMERCIAL_AVANS_3095_2_2, 'avans'], [InterestTypeCode.TTK_1530, 'TTK 1530']] as const) {
      const rows = (await db.rateSchedule.findMany({ where: { tenantId: officeId, interestType: type }, select: RATE_ROW_SELECT })).map(toStoredRateRow);
      const problems = diffRateTable(rows, verifiedRateCatalog(type)).stale.map((row) => row.problem);
      const own = added('ORAN');
      expect([own[`${name}: yeni sürümün "oranı farklı" saydığı`], own[`${name}: oranı aynı, doğrulama / onay bilgisi ya da bitişi yok`], own[`${name}: dönemi için doğrulanmış oran yok`]])
        .toEqual(['ORAN_FARKLI', 'DOGRULANMAMIS', 'KAYNAGI_YOK'].map((kind) => problems.filter((problem) => problem === kind).length));
    }
  });

  it('S14: bakiye farkı; dağıtımın mahsubu ve karışık para birimi fark sayılmaz', () => {
    expect(Object.values(added('BAKIYE'))).toEqual([5, 1, 1, 1, 1]);
  });

  it('S14 ve karar 70: eksik iptal ürünün kendi denetimiyle aynı dosyayı bulur', async () => {
    expect(added('IPTAL')).toEqual({
      'geri alınmış defter ödemesi': 2,
      'ters kaydında kalem dağılımı olmayan iptal': 1,
      'karar 70: yeni ödemeyi bekletecek alacak kalemi': 1,
      'karar 70: böyle kalemi olan dosya': 1,
      'iptal ya da iade edilmiş tahsilat': 3,
      'bunlardan defterde hâlâ geçerli ödemesi duran': 1,
      'bunlardan dağıtımı hâlâ işlenmiş duran, elle düzeltme işareti olmayan': 1,
    });
    const unsettled = async (caseId: string) =>
      hasUnsettledReversal(db, { tenantId, caseId }, (await db.claimItem.findMany({ where: { caseId }, select: { id: true } })).map((row) => row.id));
    expect([await unsettled(settledCase), await unsettled(unsettledCase)]).toEqual([false, true]);
  });

  it('S50: deftere girmemiş eski tahsilat; bekletilen sayılmaz, çevrilmiş dosyada döviz başka para birimidir', () => {
    expect(added('ESKI_TAHSILAT')).toEqual({
      'onaylı tahsilat': 10,
      'bunlardan mahsubu bekletilen': 1,
      'deftere girmemiş tahsilat (bekletilen hariç)': 4,
      'bunlardan dosyanın borcuyla aynı para biriminde': 2,
      'bunlardan başka para biriminde': 2,
      'böyle tahsilatı olan dosya': 4,
      'bunlardan etkin dosya': 3,
      'defteri olan dosya: ödeme borçtan düşülmüyor': 1,
    });
  });

  it('S14: eksik mahsup; fazla ödeme kaydı olan ödeme eksik sayılmaz', () => {
    expect(Object.values(added('MAHSUP'))).toEqual([6, 1, 1, 1, 3, 1, 1]);
  });

  it('S14, S49: kapanışı durduran eski defter ödemeleri; tam dağıtılmış ve geri alınmış ödeme durdurmaz', async () => {
    const baseline = (await count()).KAPANIS;
    const seed = async (linked: boolean, allocated: number, status: string) => {
      const caseId = await mkCase();
      const row = await payment(caseId, linked ? (await collection(caseId)).id : null);
      const line = await item(caseId, { status });
      await allocate(row.id, line.id, allocated);
      return { caseId, row };
    };
    await seed(false, 777.43, 'ACTIVE');
    await seed(false, 500, 'ACTIVE');
    await seed(true, 777.43, 'CANCELLED');
    await seed(false, 500, 'CANCELLED'); // iki neden birden: dosya bir kez sayılır
    await seed(true, 777.43, 'WAIVED');
    const reversed = await seed(false, 500, 'ACTIVE');
    await db.ledgerEntry.create({ data: { tenantId, caseId: reversed.caseId, entryType: 'REVERSAL', amount: -777.43, reversesLedgerEntryId: reversed.row.id } });
    const now = (await count()).KAPANIS;
    expect(Object.entries(now).map(([label, value]) => value - baseline[label])).toEqual([3, 2, 3, 4]);
  });

  it('S14: müvekkil bağı eksik dosyalar', () => {
    const own = added('MUVEKKIL');
    expect(own).toMatchObject({
      'müvekkili yazılı, o müvekkilin taraf kaydı yok': 2,
      'bunlardan etkin dosya': 1,
      'bunlardan yalnız başka müvekkilin taraf kaydı olan': 1,
      'kimlik numarası bu yüzden herkese maskeli kalan (en çok)': 1,
    });
    expect(own['müvekkili hiç yazılmamış ve taraf kaydı olmayan dosya']).toBe(own.dosya - 7); // müvekkili yazılı 7 dosya: 5 bakiye, 2 burada
  });

  it('S14: TK 21 kayıtları; Türkiye takvim günü karşılaştırılır, usulsüz tebliğ ve iptal edilen evrak sayılmaz', () => {
    expect(Object.values(added('TK21'))).toEqual([3, 5, 1, 1, 3, 1, 1, 1, 1]);
  });

  it('S51: çelişkili faiz kayıtları; iptal edilen kalem ve yalın "faiz işlemez" kaydı çelişki değildir', () => {
    expect(Object.values(added('CELISKILI_FAIZ'))).toEqual([4, 2, 1, 1, 1, 2, 1]);
  });

  it('FAIZ notu: beş grubun sayısı ürünün kendi kurallarının bulduğu kalemlerle aynıdır', async () => {
    const own = { dayanaksiz: 0, kosulsuz: 0, ilam: 0, cakisan: 0, akdi: 0 };
    for (const caseId of stopCases) {
      const caseRow = await db.case.findUniqueOrThrow({ where: { id: caseId } });
      const items = (await db.claimItem.findMany({ where: { caseId } })).map((row) => toClaimItemInput(row, new Set()));
      const filingDay = filingDayOf(caseRow.caseDate);
      const { buckets } = assembleClaimBuckets(items, { interestType: caseRow.interestType, interestStartDate: toISO(caseRow.interestStartDate), enforcementProceedingDate: filingDay });
      const { stops } = checkPrincipalRecords(buckets, '2026-12-31');
      own.kosulsuz += [...stops.values()].filter((code) => code === 'TTK1530_TERMS_MISSING').length;
      own.cakisan += [...stops.values()].filter((code) => code === 'CONTRACT_RATE_PERIODS_OVERLAP').length;
      own.ilam += items.filter(judgmentFeeTypeUnconfirmed).length;
      own.dayanaksiz += splitRecordedInterest({ items, principals: buckets, payments: [], filingDay, asOfDate: '2026-12-31' }).carry.filter((row) => row.reasonCode === 'PRE_FILING_START_UNCONFIRMED').length;
      own.akdi += buckets.filter((bucket) => closedContractPeriod(bucket).some((row) => (row.validTo as string) >= bucket.startDate)).length;
    }
    expect(own).toEqual({ dayanaksiz: 4, kosulsuz: 1, ilam: 2, cakisan: 1, akdi: 1 });
    expect(Object.values(added('FAIZ_DURUS'))).toEqual([own.dayanaksiz, 1, own.kosulsuz, own.ilam, own.cakisan, 7, 6, own.akdi, 1]);
  });

  it('S28: kartı kalemleriyle çelişen dosya sayısı belge kapısının (cardClaimConflict) durdurduğu dosya sayısıdır', async () => {
    const stopped = [];
    for (const id of [...cardCases, ...stopCases]) {
      const row = await db.case.findUniqueOrThrow({ where: { id }, include: { dues: true, claimItems: true } });
      const text = cardClaimConflict(row, row.dues, row.claimItems);
      if (text) stopped.push([text.includes('Dosya kartında asıl alacak'), text.includes('Dosya kartında faiz türü')]);
    }
    const counts = Object.values(added('KART_KALEM'));
    expect(counts).toEqual([stopped.filter(([amount]) => amount).length, stopped.filter(([, type]) => type).length, stopped.length, stopped.length - 1]);
    expect(counts).toEqual([3, 3, 6, 5]);
  });
});

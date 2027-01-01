/**
 * K-1: gün yazan öteki uçlar (kambiyo evrakı, ihtiyati haciz, kira, rehin, tebligat, borçlu, dış dosya, takvim, müvekkil, vekâletname, hesap)
 * bozuk, eksik ya da ISO dışı günü 400 ile geri çevirir; saatli günü Türkiye gününe yazar. An taşıyan alan (görev) gönderildiği gibi kalır.
 * Gerçek AppModule + HTTP + PostgreSQL; veri sentetik.
 */
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('kapsam dışı'); } }));
import { Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { CaseRecoveryWorld } from './case-recovery-world.fixture';

const url = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !url) throw new Error('K-1 DB gate blocked: CI requires an approved TEST_DATABASE_URL.');
const dbDescribe = url ? describe : describe.skip;

const BAD = ['2026', '2026-01', '1', '01.02.2026', '20260115', '2026-W03', '2026-015', '2026-02-30', '2026-02-30T10:00:00Z', 'Jan 15 2026', 'dün'];
/** Gönderilen → kaydedilen gün. İlk ikisi web istemcisinin bugün gönderdiği biçimdir (tarih seçici; `new Date(gün).toISOString()`). */
const GOOD: [string, string][] = [
  ['2026-01-15', '2026-01-15'], ['2026-01-15T00:00:00.000Z', '2026-01-15'], ['2026-01-01T23:30:00Z', '2026-01-02'], ['2026-01-02T01:30:00+03:00', '2026-01-02'],
];
/** Geri çevirme gerekçesi gün olmalıdır: başka nedenle dönen 400 sayılmaz. */
const DAY_MESSAGE = /takvim|geçerli (bir )?(tarih|gün)|tarihi geçerli değil|geçersiz|valid ISO 8601/i;
const refused = (res: request.Response) => [res.status, DAY_MESSAGE.test(JSON.stringify(res.body.message)) || res.body.message];
type Verb = 'post' | 'put' | 'patch';
type Row = Record<string, unknown> | null;
/** Ad, gün alanları (gövde adı → sütun adı), yazan çağrı, yazılan satır. */
type Route = [string, Record<string, string>, (fields: object) => Promise<request.Response>, (body: any) => Promise<Row>];

dbDescribe('gün girdisi', () => {
  jest.setTimeout(900_000);
  let db: PrismaClient; let w: CaseRecoveryWorld;
  const id: Record<string, string> = {};
  const send = (verb: Verb, path: string, body: object) => request(w.server)[verb](`/api${path}`).set('Authorization', `Bearer ${w.admin.token}`).send(body);
  const iso = (value: unknown) => (value as Date | null | undefined)?.toISOString() ?? null;
  const same = (names: string[]) => Object.fromEntries(names.map((name) => [name, name]));

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: url! } } });
    w = new CaseRecoveryWorld(db, url!, false);
    await w.start();
    await w.appoint(w.admin, w.second);
    for (const who of [w.admin, w.second]) for (const client of [w.a, w.b]) await w.allow(who, client);
    const base = { tenantId: w.tenantId, caseId: w.own.id };
    const day = new Date('2025-06-01');
    const amount = new Prisma.Decimal('7.43');
    id.instrument = (await db.caseInstrument.create({ data: { ...base, instrumentType: 'SENET', serialNo: 'S-0', issueDate: day, amount } as never })).id;
    id.order = (await (db as any).precautionaryOrder.create({ data: { ...base, orderType: 'IHTIYATI_HACIZ', courtName: 'Sentetik Mahkeme', decisionDate: day, securedAmount: amount } })).id;
    id.lease = (await db.caseLease.create({ data: { ...base, propertyType: 'KONUT', propertyAddress: 'Sentetik adres', startDate: day, monthlyRent: amount } as never })).id;
    id.collateral = (await db.caseCollateral.create({ data: { ...base, collateralType: 'IPOTEK', description: 'Sentetik', mortgageDeedNature: 'KREDI_HESAP_OZETI' } as never })).id;
    id.notice = (await db.tebligat.create({ data: { ...base, caseDebtorId: w.own.caseDebtorId, tebligatType: 'ODEME_EMRI', addressType: 'BILINEN', channel: 'PTT', recipientName: 'Sentetik', addressText: 'Sentetik adres' } as never })).id;
    id.address = (await db.debtorAddress.create({ data: { debtorId: w.own.debtorId, type: 'MERNIS', street: 'Sentetik', city: 'Ankara', tk21_2Eligibility: 'APPLICABLE' } as never })).id;
    id.estate = (await db.debtor.create({ data: { tenantId: w.tenantId, type: 'ESTATE', name: 'Sentetik Tereke' } })).id;
    await db.caseDebtor.create({ data: { caseId: w.own.id, debtorId: id.estate } });
    id.event = (await db.calendarEvent.create({ data: { tenantId: w.tenantId, createdById: w.admin.userId, title: 'Sentetik', date: day, type: 'DIGER' } })).id;
    id.poa = (await db.clientPowerOfAttorney.create({ data: { tenantId: w.tenantId, clientId: w.a, notaryName: 'Sentetik Noter' } as never })).id;
  });
  afterAll(async () => { await w?.stop(); await db?.$disconnect(); });

  const external = async () => (await db.externalCase.create({
    data: { tenantId: w.tenantId, caseDebtorId: w.own.caseDebtorId, externalOffice: 'Sentetik', externalCaseNo: `D-${randomUUID()}`, counterpartyName: 'Sentetik', claimAmount: new Prisma.Decimal(5), attachmentStatus: 'HACIZ_TALEP' } as never,
  })).id;
  const externalRow = (body: any) => db.externalCase.findUnique({ where: { id: body.externalCase.id } });
  const putClient = async (f: object) => send('put', `/clients/${w.a}`, { expectedVersion: (await db.client.findUnique({ where: { id: w.a } }))!.version, ...f });
  const lease = ['startDate', 'endDate', 'evictionNoticeDate', 'evictionCommitmentDate'];
  const instrument = ['issueDate', 'maturityDate', 'protestDate', 'bounceDate'];
  const caseDebtor = () => db.caseDebtor.findUnique({ where: { id: w.own.caseDebtorId } });

  const ROUTES: Route[] = [
    ['POST /case-instruments', same(instrument), (f) => send('post', '/case-instruments', { caseId: w.own.id, instrumentType: 'SENET', serialNo: `S-${randomUUID()}`, issueDate: '2026-01-05', amount: 7.43, ...f }), (b) => db.caseInstrument.findUnique({ where: { id: b.id } })],
    ['PUT /case-instruments/:id', same(instrument), (f) => send('put', `/case-instruments/${id.instrument}`, f), () => db.caseInstrument.findUnique({ where: { id: id.instrument } })],
    ['POST /precautionary-orders', same(['decisionDate']), (f) => send('post', '/precautionary-orders', { caseId: w.own.id, courtName: 'Sentetik Mahkeme', securedAmount: 7.43, ...f }), (b) => (db as any).precautionaryOrder.findUnique({ where: { id: b.id } })],
    ['PUT /precautionary-orders/:id', same(['decisionDate']), (f) => send('put', `/precautionary-orders/${id.order}`, f), () => (db as any).precautionaryOrder.findUnique({ where: { id: id.order } })],
    ['POST /case-leases', same(lease), async (f) => { await db.caseLease.deleteMany({ where: { caseId: w.own.id, id: { not: id.lease } } }); return send('post', '/case-leases', { caseId: w.own.id, propertyType: 'KONUT', propertyAddress: 'Sentetik adres', startDate: '2026-01-05', monthlyRent: 7.43, ...f }); }, (b) => db.caseLease.findUnique({ where: { id: b.id } })],
    ['PUT /case-leases/:id', same(lease), (f) => send('put', `/case-leases/${id.lease}`, f), () => db.caseLease.findUnique({ where: { id: id.lease } })],
    ['POST /case-collaterals', same(['registrationDate', 'accountStatementServedAt']), (f) => send('post', '/case-collaterals', { caseId: w.own.id, collateralType: 'IPOTEK', description: 'Sentetik', mortgageDeedNature: 'KREDI_HESAP_OZETI', ...f }), (b) => db.caseCollateral.findUnique({ where: { id: b.id } })],
    ['PUT /case-collaterals/:id', same(['registrationDate', 'accountStatementServedAt']), (f) => send('put', `/case-collaterals/${id.collateral}`, f), () => db.caseCollateral.findUnique({ where: { id: id.collateral } })],
    ['PUT /tebligat/:id', same(['sentAt']), (f) => send('put', `/tebligat/${id.notice}`, f), () => db.tebligat.findUnique({ where: { id: id.notice } })],
    ['POST /external-cases/:id/transition-status', same(['statusOccurredAt']), async (f) => send('post', `/external-cases/${await external()}/transition-status`, { expectedStatus: 'HACIZ_TALEP', targetStatus: 'HACIZ_KONDU', ...f }), externalRow],
    ['POST /external-cases/:id/close', same(['statusOccurredAt']), async (f) => send('post', `/external-cases/${await external()}/close`, { expectedStatus: 'HACIZ_TALEP', closureReason: 'OTHER', ...f }), externalRow],
    ['PUT /external-cases/:id', same(['attachedAt']), (f) => send('put', `/external-cases/${w.own.ids[3]}`, f), () => db.externalCase.findUnique({ where: { id: w.own.ids[3] } })],
    ['PUT /debtors/case/:caseId/:caseDebtorId/service', same(['sentAt', 'returnedAt']), async (f) => {
      await db.caseDebtor.update({ where: { id: w.own.caseDebtorId }, data: { serviceStatus: 'NOT_STARTED', sentAt: null, returnedAt: null } });
      return send('put', `/debtors/case/${w.own.id}/${w.own.caseDebtorId}/service`, { status: 'RETURNED', directEntry: true, returnedAt: '2026-01-20', ...f });
    }, caseDebtor],
    ['PATCH /cases/:id/debtors/:id/notification', same(['notificationSentDate', 'notificationDeliveredDate']), (f) => send('patch', `/cases/${w.own.id}/debtors/${w.own.caseDebtorId}/notification`, f), caseDebtor],
    ['PUT /debtors/:id', same(['birthDate']), (f) => send('put', `/debtors/${w.own.debtorId}`, f), () => db.debtor.findUnique({ where: { id: w.own.debtorId } })],
    ['PUT /debtors/:id (tereke)', same(['deathDate']), (f) => send('put', `/debtors/${id.estate}`, f), () => db.debtor.findUnique({ where: { id: id.estate } })],
    ['POST /addresses/:id/tk21-2', { muhtarDeliveryDate: 'tk21_2MuhtarDate', doorPostingDate: 'tk21_2DoorPostDate', noticeDate: 'tk21_2NoticeDate' },
      (f) => send('post', `/addresses/${id.address}/tk21-2`, { muhtarDeliveryDate: '2026-01-05', doorPostingDate: '2026-01-05', noticeDate: '2026-01-05', ...f }), () => db.debtorAddress.findUnique({ where: { id: id.address } })],
    ['POST /calendar/events', same(['date']), (f) => send('post', '/calendar/events', { title: 'Sentetik', type: 'DIGER', time: '10:00', ...f }), (b) => db.calendarEvent.findUnique({ where: { id: b.id } })],
    ['PUT /calendar/events/:id', same(['date']), (f) => send('put', `/calendar/events/${id.event}`, f), () => db.calendarEvent.findUnique({ where: { id: id.event } })],
    ['PUT /clients/:id', same(['birthDate', 'foundingDate', 'poaStartDate']), putClient, () => db.client.findUnique({ where: { id: w.a } })],
    ['POST /poa', same(['dateIssued', 'validUntil']), (f) => send('post', '/poa', { clientId: w.a, notaryName: `Sentetik ${randomUUID()}`, ...f }), (b) => db.clientPowerOfAttorney.findUnique({ where: { id: b.id } })],
    ['PUT /poa/:id', same(['dateIssued', 'validUntil']), (f) => send('put', `/poa/${id.poa}`, f), () => db.clientPowerOfAttorney.findUnique({ where: { id: id.poa } })],
  ];

  it.each(ROUTES)('%s: bozuk gün 400', async (_name, fields, call) => {
    const seen: unknown[] = [];
    for (const field of Object.keys(fields)) for (const day of BAD) seen.push([field, day, ...refused(await call({ [field]: day }))]);
    expect(seen).toEqual(Object.keys(fields).flatMap((field) => BAD.map((day) => [field, day, 400, true])));
  });

  it.each(ROUTES)('%s: geçerli gün Türkiye gününe yazılır', async (_name, fields, call, read) => {
    const seen: unknown[] = []; const expected: unknown[] = [];
    for (const [field, column] of Object.entries(fields)) for (const [day, stored] of GOOD) {
      const res = await call({ [field]: day });
      seen.push([field, day, res.status < 300 ? iso((await read(res.body))?.[column]) : `${res.status} ${res.text}`]);
      expected.push([field, day, `${stored}T00:00:00.000Z`]);
    }
    expect(seen).toEqual(expected);
  });

  it('posta sonucunun ve tebliğ düzeltmesinin günü denetlenir, Türkiye gününe yazılır', async () => {
    const wrong: unknown[] = [];
    const check = (name: string, field: string, day: string, [status, reason]: unknown[]) => { if (status !== 400 || reason !== true) wrong.push([name, field, day, status, reason]); };
    const result = { pttResult: 'MUHTARLIGA_BIRAKILDI', tk21Type: 'TK_21_1', muhtarlikDate: '2026-01-15', noticeSameDay: true };
    for (const field of ['muhtarlikDate', 'ilanDate', 'pttResultDate', 'tk20CompletionDate']) for (const day of BAD) check('ptt-result', field, day, refused(await send('post', `/tebligat/${id.notice}/ptt-result`, { ...result, [field]: day })));
    expect(wrong).toEqual([]);
    await db.tebligat.update({ where: { id: id.notice }, data: { sentAt: new Date('2025-12-20') } });
    const done = await send('post', `/tebligat/${id.notice}/ptt-result`, { ...result, muhtarlikDate: '2026-01-01T23:30:00Z' });
    expect([done.status, done.status < 300 ? '' : done.text]).toEqual([201, '']);
    expect(iso((await db.tebligat.findUnique({ where: { id: id.notice } }))?.muhtarlikDate)).toBe('2026-01-02T00:00:00.000Z');
    for (const field of ['sentDate', 'deliveredDate', 'muhtarlikDate', 'ilanDate', 'pttResultDate', 'tk20CompletionDate', 'declaredDate', 'notDeliveredDate']) for (const day of BAD)
      check('service-date', field, day, refused(await send('post', `/tebligat/${id.notice}/service-date`, { reason: 'Sentetik', [field]: day })));
    expect(wrong).toEqual([]);
  });

  it('görevin son tarihi an taşır: bozuk biçim 400, saat gönderildiği gibi kalır, null siler', async () => {
    const made = await send('post', '/tasks', { title: 'Sentetik görev', dueDate: '2026-01-15T20:59:59.000Z' });
    expect([made.status, made.status === 201 ? '' : made.text]).toEqual([201, '']);
    const stored = async () => iso((await db.task.findUnique({ where: { id: made.body.id } }))?.dueDate);
    expect(await stored()).toBe('2026-01-15T20:59:59.000Z');
    const seen: unknown[] = [];
    for (const day of BAD) {
      seen.push(['post', day, (await send('post', '/tasks', { title: 'Sentetik görev', dueDate: day })).status]);
      seen.push(['put', day, (await send('put', `/tasks/${made.body.id}`, { dueDate: day })).status]);
    }
    expect(seen).toEqual(BAD.flatMap((day) => [['post', day, 400], ['put', day, 400]]));
    expect((await send('put', `/tasks/${made.body.id}`, { dueDate: '2026-01-16T09:30:00.000Z' })).status).toBe(200);
    expect(await stored()).toBe('2026-01-16T09:30:00.000Z');
    expect((await send('put', `/tasks/${made.body.id}`, { dueDate: null })).status).toBe(200);
    expect(await stored()).toBeNull();
  });

  it('tebligat durumunun teslim tarihi an taşır: bozuk değer 400 ve kayıt değişmez, saat kalır, harekete Türkiye günü yazılır', async () => {
    const base = { caseId: w.own.id, type: 'PAYMENT_ORDER', channel: 'E_TEBLIGAT', recipient: 'Sentetik' } as never;
    const row = await db.notificationQueue.create({ data: base });
    const put = (notice: string, deliveredAt: unknown) => send('put', `/notifications/${notice}/status`, { status: 'DELIVERED', deliveredAt });
    const moves = () => db.caseLifecycle.findMany({ where: { caseId: w.own.id, action: 'Tebligat teslim edildi' }, orderBy: { createdAt: 'asc' } });
    const before = (await moves()).length;
    const bad = [...BAD, 'Feb 30 2026', '2026-13-01', '2026-01-15T25:00:00Z', ' ', 0, 5, true, false, ['2026-01-15'], {}];
    const seen: unknown[] = [];
    for (const day of bad) seen.push([day, ...refused(await put(row.id, day))]);
    expect(seen).toEqual(bad.map((day) => [day, 400, true]));
    expect(await db.notificationQueue.findUnique({ where: { id: row.id } })).toEqual(row);
    expect((await moves()).length).toBe(before);

    const good: [string, string, string][] = [
      ['2026-01-15', '2026-01-15T00:00:00.000Z', '15.01.2026'], ['2026-01-15T12:00:00.000Z', '2026-01-15T12:00:00.000Z', '15.01.2026'],
      ['2026-01-31T21:30:00Z', '2026-01-31T21:30:00.000Z', '01.02.2026'], ['2026-02-01T00:30:00+03:00', '2026-01-31T21:30:00.000Z', '01.02.2026'],
    ];
    for (const [sent, stored, day] of good) {
      const notice = await db.notificationQueue.create({ data: base });
      expect([sent, (await put(notice.id, sent)).status]).toEqual([sent, 200]);
      expect([sent, iso((await db.notificationQueue.findUnique({ where: { id: notice.id } }))?.deliveredAt), (await moves()).at(-1)?.description]).toEqual([sent, stored, `Teslim tarihi: ${day}`]);
    }
    for (const empty of [undefined, null, '']) {
      const notice = await db.notificationQueue.create({ data: base });
      expect([empty, (await put(notice.id, empty)).status, (await moves()).at(-1)?.description]).toEqual([empty, 200, 'Teslim tarihi: belirtilmedi']);
    }
  });

  it('borç hatırlatma metni, çek şikâyeti verisi ve banka eşitlemesi bozuk günle çalışmaz; saatli gün Türkiye günüyle yazılır', async () => {
    const reminder = (dueDate?: unknown) => send('post', '/notifications/collection-templates', { debtorName: 'Sentetik', amount: 777.43, currency: 'TRY', dueDate });
    const party = { name: 'Sentetik' };
    const complaint = (dates: object) => send('post', '/related-lawsuits/prepare/karsiliksiz-cek', { creditor: party, debtor: party, instrument: { serialNo: 'S-1', amount: 777.43, bank: 'Sentetik', presentationDate: '2026-01-15', ...dates } });
    const account = await db.bankAccount.create({ data: { tenantId: w.tenantId, bankCode: '0000', bankName: 'Sentetik', iban: 'TR000000000000000000000777', ownerType: 'TENANT', ownerName: 'Sentetik' } });
    const wrong: unknown[] = [];
    const sync = (range: object) => send('post', `/bank/accounts/${account.id}/sync`, range);
    for (const day of [...BAD, 'Feb 30 2026', 5]) for (const [name, answer] of Object.entries({
      dueDate: await reminder(day), presentationDate: await complaint({ presentationDate: day }), dishonorDate: await complaint({ dishonorDate: day }),
      startDate: await sync({ startDate: day }), endDate: await sync({ endDate: day }),
    })) { const [status, reason] = refused(answer); if (status !== 400 || reason !== true) wrong.push([name, day, status, reason]); }
    expect(wrong).toEqual([]);
    expect(await db.bankIntegrationLog.count({ where: { bankAccountId: account.id } })).toBe(0);

    for (const day of ['2026-01-02', '2026-01-01T23:30:00Z']) {
      const text = (await reminder(day)).body.data;
      expect([day, text.sms.includes('02.01.2026'), text.email.body.includes('Vade Tarihi: 02.01.2026')]).toEqual([day, true, true]);
      expect((await complaint({ presentationDate: day, dishonorDate: day })).body.data.cek).toMatchObject({ ibraz_tarihi: '2026-01-02', karsilik_tarihi: '2026-01-02' });
    }
    for (const empty of [undefined, null, '']) expect([empty, (await reminder(empty)).status]).toEqual([empty, 201]);
  });

  it('boş gün eskisi gibi siler ya da yok sayılır', async () => {
    const cleared: [Verb, string, string, () => Promise<Row>][] = [
      ['put', `/case-instruments/${id.instrument}`, 'maturityDate', () => db.caseInstrument.findUnique({ where: { id: id.instrument } })],
      ['put', `/case-leases/${id.lease}`, 'endDate', () => db.caseLease.findUnique({ where: { id: id.lease } })],
      ['put', `/case-collaterals/${id.collateral}`, 'registrationDate', () => db.caseCollateral.findUnique({ where: { id: id.collateral } })],
      ['patch', `/cases/${w.own.id}/debtors/${w.own.caseDebtorId}/notification`, 'notificationSentDate', caseDebtor],
    ];
    for (const [verb, path, field, read] of cleared) for (const empty of ['', null]) {
      expect([path, (await send(verb, path, { [field]: '2026-01-15' })).status]).toEqual([path, 200]);
      expect([path, empty, (await send(verb, path, { [field]: empty })).status, (await read())?.[field]]).toEqual([path, empty, 200, null]);
    }
    expect((await putClient({ birthDate: '2026-01-15' })).status).toBe(200);
    expect((await putClient({ birthDate: '' })).status).toBe(200);
    expect(iso((await db.client.findUnique({ where: { id: w.a } }))?.birthDate)).toBe('2026-01-15T00:00:00.000Z');
  });

  it('zamanaşımı ve ilgili dava hesapları bozuk günle çalışmaz; saatli gün Türkiye günüyle aynı sonucu verir', async () => {
    const dates = (field: string, day: string) => ({ instrumentType: 'CEK', caseType: 'KAMBIYO', stage: 'OBJECTION', instrumentDates: { [field]: day } });
    const cases: [string, string, (day: string) => object][] = [
      ...['startDate', 'lastInterruptionDate'].map((field): [string, string, (day: string) => object] => ['/limitation-engine/check', field, (day) => ({ caseType: 'ILAMSIZ', startDate: '2020-01-05', [field]: day })]),
      ...['judgmentDate', 'instrumentStartDate', 'generalStartDate'].map((field): [string, string, (day: string) => object] => ['/limitation-engine/recommend', field, (day) => ({ hasJudgment: true, hasInstrument: true, instrumentType: 'CEK', [field]: day })]),
      ['/limitation-engine/log-risk', 'startDateInput', (day) => ({ claimTypeCode: 'GENEL', level: 'GREEN', startDateInput: day })],
      ...['/related-lawsuits/check-available', '/related-lawsuits/recommendations'].flatMap((path) => ['presentationDate', 'maturityDate', 'objectionDate'].map((field): [string, string, (day: string) => object] => [path, field, (day) => dates(field, day)])),
    ];
    const wrong: unknown[] = [];
    for (const [path, field, body] of cases) {
      for (const day of BAD) { const [status, reason] = refused(await send('post', path, body(day))); if (status !== 400 || reason !== true) wrong.push([path, field, day, status, reason]); }
      const [plain, timed] = [await send('post', path, body('2026-01-02')), await send('post', path, body('2026-01-01T23:30:00Z'))];
      if (plain.status >= 300 || timed.status !== plain.status || JSON.stringify(timed.body) !== JSON.stringify(plain.body)) wrong.push([path, field, plain.status, timed.status, plain.text, timed.text]);
    }
    expect(wrong).toEqual([]);
  });
});

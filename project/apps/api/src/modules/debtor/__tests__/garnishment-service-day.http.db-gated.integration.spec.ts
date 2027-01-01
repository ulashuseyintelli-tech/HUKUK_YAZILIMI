// CaseModule grafiği `pdf-poppler`'ı yükler; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { metinOnayla } from '../../../../test/belge-metni-onayi';
import { appointFinanceManager, grantClientFinance } from '../../../../test/finance-access';
import { buildScopeApp } from '../../../../test/p3-scope-world';
import { withSingleConnectionApp } from '../../../../test/single-connection-app';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { turkeyToday } from '../../../common/turkey-calendar';
import { CaseModule } from '../../case/case.module';
import { CaseDebtorLifecycleGuardService } from '../../case-debtor-lifecycle-guard/case-debtor-lifecycle-guard.service';
import { DocumentModule } from '../../document/document.module';
import { serviceDateWarningsOf } from '../../task/service-date-warning';
import { TaskModule } from '../../task/task.module';
import { SchedulerService } from '../../scheduler/scheduler.service';
import { extractPdfText, stripWhitespace } from '../../template-engine/__tests__/pdf-text-extract';
import { DebtorModule } from '../debtor.module';

/**
 * 89 ihbarnamelerinin süresi tebliğ gününden sayılır (İİK m. 89; K-METIN 3, 31.12.2026). Gerçek HTTP, tek kullanımlık PostgreSQL; kişiler
 * ve tutarlar sentetiktir. Günler bugünden geriye sayılır; pay, son günün tatile rastlamasını da karşılar.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error('GARNISHMENT-SERVICE-DAY DB gate blocked: CI requires an approved TEST_DATABASE_URL.');
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb('89 ihbarnamesi tebliğ günü (gerçek HTTP + PostgreSQL)', () => {
  jest.setTimeout(300_000);
  let db: PrismaClient;
  let app: INestApplication;
  const suffix = randomUUID().slice(0, 8);
  const tenantId = `test-89-a-${suffix}`;
  const other = `test-89-b-${suffix}`;
  const user = {} as Record<'sahip' | 'baska', string>;
  let clientId: string;
  let debtorId: string;
  let seq = 0;
  /** Bugünden `gun` gün öncesi (Türkiye günü, YYYY-MM-DD). */
  const once = (gun: number) => new Date(Date.parse(`${turkeyToday()}T00:00:00Z`) - gun * 86_400_000).toISOString().slice(0, 10);
  const get = (path: string) => request(app.getHttpServer()).get(path).set('x-test-user-id', user.sahip);
  const post = (path: string, body: object, who: keyof typeof user = 'sahip') => request(app.getHttpServer()).post(path).set('x-test-user-id', user[who]).send(body);
  const kisi = (id: string) => db.thirdParty.findUniqueOrThrow({ where: { id } });

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [CaseModule, DebtorModule, DocumentModule, TaskModule]);
    for (const id of [tenantId, other]) {
      await db.tenant.create({ data: { id, name: id, slug: id } });
      await db.office.create({ data: { tenantId: id, name: 'Sentetik ofis' } });
    }
    const mkUser = async (name: string, tenant: string) => (await db.user.create({ data: { tenantId: tenant, email: `${name}-${suffix}@example.test`, name: 'Sentetik', surname: name, role: 'ADMIN' } })).id;
    Object.assign(user, { sahip: await mkUser('sahip', tenantId), baska: await mkUser('baska', other) });
    clientId = (await db.client.create({ data: { tenantId, type: 'COMPANY', companyName: 'Sentetik Alacaklı A.Ş.', displayName: 'Sentetik Alacaklı A.Ş.', vkn: '1234567890', address: 'Sentetik Cadde No:7', city: 'İzmir' } as never })).id;
    debtorId = (await db.debtor.create({ data: { tenantId, type: 'COMPANY', name: 'Sentetik Borçlu Ltd.' } as never })).id;
    await db.debtorAddress.create({ data: { debtorId, street: 'Sentetik Sokak No:1', city: 'İstanbul', fullText: 'Sentetik Sokak No:1' } });
    await appointFinanceManager(db, tenantId, user.sahip);
    await appointFinanceManager(db, other, user.baska);
    await grantClientFinance(db, tenantId, user.sahip, clientId);
    await metinOnayla(db, tenantId, user.sahip);
  });
  afterAll(async () => {
    await app?.close();
    await db.tenant.deleteMany({ where: { id: { in: [tenantId, other] } } }).catch(() => undefined);
    await db.$disconnect();
  });

  /** Tek faizsiz kalemli dosya ve ona bağlı üçüncü kişi. */
  async function mkThird(data: Record<string, unknown> = {}): Promise<{ caseId: string; id: string; name: string }> {
    const { id: caseId } = await db.case.create({ data: { tenantId, clientId, fileNumber: `89-${++seq}-${suffix}`, type: 'GENERAL_EXECUTION', currency: 'TRY', caseDate: new Date(once(200)), startDate: new Date(once(200)) } as never });
    await db.caseClient.create({ data: { caseId, clientId } as never });
    const cd = await db.caseDebtor.create({ data: { caseId, debtorId, role: 'ASIL_BORCLU' } as never });
    await db.claimItem.create({
      data: {
        tenantId, caseId, itemType: 'PRINCIPAL', status: 'ACTIVE', originalAmount: 777.43, demandedAmount: 777.43, amount: 777.43, currency: 'TRY', description: 'Cari hesap alacağı', dueDate: new Date(once(200)),
        interestAccrualStatus: 'NO_INTEREST', noInterestReason: 'sentetik', noInterestConfirmedById: user.sahip, noInterestConfirmedAt: new Date(),
      } as never,
    });
    const name = `Sentetik Banka ${seq}`;
    return { caseId, name, id: (await db.thirdParty.create({ data: { tenantId, caseDebtorId: cd.id, type: 'BANKA', name, address: 'Sentetik adres', ...data } as never })).id };
  }
  /** Aynı dosyaya ikinci borçlu ve (verilirse) onun üçüncü kişisi. */
  async function ikinciBorclu(caseId: string, uc?: Record<string, unknown>) {
    const d = await db.debtor.create({ data: { tenantId, type: 'COMPANY', name: `Sentetik İkinci Borçlu ${seq}` } as never });
    await db.debtorAddress.create({ data: { debtorId: d.id, street: 'Sentetik Sokak No:1', city: 'İstanbul', fullText: 'Sentetik Sokak No:1' } });
    const cd = await db.caseDebtor.create({ data: { caseId, debtorId: d.id, role: 'ASIL_BORCLU' } as never });
    return { cdId: cd.id, ad: d.name, ucId: uc && (await db.thirdParty.create({ data: { tenantId, caseDebtorId: cd.id, type: 'BANKA', address: 'Sentetik adres', ...uc } as never })).id };
  }
  const zamanlayici = () => new SchedulerService(db as never, { record: () => undefined } as never, undefined!, undefined!, new CaseDebtorLifecycleGuardService(db as never), undefined!);
  const uyariSayisi = (taskId: string) => db.taskServiceDateWarning.count({ where: { taskId } });
  const kaydet = async (id: string, body: object) => {
    const res = await post(`/third-parties/${id}/ihbarname`, body);
    return res.status === 201 ? 'KAYDEDİLDİ' : res.body.code;
  };
  const belge = (caseId: string, id: string | undefined, n: 2 | 3) => post(`/documents/case/${caseId}/ihbarname-89-${n}`, {
    name: 'Sentetik Banka', type: 'BANKA', firstIhbarnameDate: once(100), secondIhbarnameDate: once(60), thirdPartyId: id,
  }).responseType('blob');
  const kod = async (send: ReturnType<typeof belge>) => { const res = await send; return res.status === 201 ? 'ÇIKTI' : JSON.parse((res.body as Buffer).toString('utf8')).code; };
  const durum = async (caseId: string) => {
    const cd = await db.caseDebtor.findFirstOrThrow({ where: { caseId } });
    return (await get(`/case-debtors/${cd.id}/third-parties/with-status`)).body[0].ihbarnameStatus;
  };

  it('gönderim günü süreyi başlatmaz: tebliğ günü girilene kadar 89/2 ne kaydedilir ne üretilir, neden yazar', async () => {
    const { caseId, id } = await mkThird();
    expect((await post(`/third-parties/${id}/send-next`, {})).status).toBe(201);
    await db.thirdParty.update({ where: { id }, data: { ihbarname89_1_date: new Date(once(100)) } });
    const neden = '89/1 tebliğ günü girilmemiş: süre başlamadı, 89/2 hazırlanamaz.';
    expect(await durum(caseId)).toMatchObject({ canProceed: false, nextAction: 'ENTER_SERVICE_DAY', daysRemaining: null, message: neden });
    expect((await post(`/third-parties/${id}/send-next`, {})).body.message).toBe(neden);
    expect(await kaydet(id, { ihbarnameType: '89_2', date: once(80) })).toBe('TEBLIG_GUNU_EKSIK');
    expect(await kod(belge(caseId, id, 2))).toBe('TEBLIG_GUNU_EKSIK');

    expect(await kaydet(id, { ihbarnameType: '89_1', servedOn: once(3) })).toBe('KAYDEDİLDİ');
    expect(await durum(caseId)).toMatchObject({ canProceed: false, nextAction: 'WAIT_RESPONSE' });
    expect(await kod(belge(caseId, id, 2))).toBe('IHBARNAME_SURESI_DOLMADI');

    expect(await kaydet(id, { ihbarnameType: '89_1', servedOn: once(90) })).toBe('KAYDEDİLDİ');
    expect(await kisi(id)).toMatchObject({ ihbarname89_1_status: 'TEBLIG_EDILDI', ihbarname89_1_served_on: new Date(`${once(90)}T00:00:00.000Z`) });
    expect(await durum(caseId)).toMatchObject({ canProceed: true, nextAction: 'SEND_89_2' });
    expect(await kod(belge(caseId, id, 2))).toBe('ÇIKTI');
  });

  it('89/3 için iki tebliğ günü de aranır; belge muhatabı ve önceki ihbarnamenin tebliğ gününü kayıttan basar', async () => {
    const { caseId, id, name } = await mkThird({ ihbarname89_1_date: new Date(once(100)), ihbarname89_1_served_on: new Date(once(95)), ihbarname89_2_date: new Date(once(70)) });
    expect(await kod(belge(caseId, id, 3))).toBe('TEBLIG_GUNU_EKSIK');
    expect(await kaydet(id, { ihbarnameType: '89_3', date: once(50) })).toBe('TEBLIG_GUNU_EKSIK');
    expect(await kaydet(id, { ihbarnameType: '89_2', servedOn: once(65) })).toBe('KAYDEDİLDİ');
    const res = await belge(caseId, id, 3);
    expect(res.status).toBe(201);
    const text = stripWhitespace(extractPdfText(res.body as Buffer).text);
    const goster = (iso: string) => iso.split('-').reverse().join('.');
    // Süre tebliğden işler: belge hazırlanma gününü değil, kayıtlı tebliğ gününü yazar (İİK m. 89/3)
    for (const part of [name, goster(once(65))]) expect(text).toContain(stripWhitespace(part));
    for (const day of [once(70), once(60)]) expect(text).not.toContain(goster(day)); // hazırlanma günü de istekteki gün de basılmaz
    const ikinci = stripWhitespace(extractPdfText((await belge(caseId, id, 2)).body as Buffer).text);
    expect([ikinci.includes(goster(once(95))), ikinci.includes(goster(once(100)))]).toEqual([true, false]);
  });

  it('tebliğ günü ileri tarihli, ihbarnameden önce ya da takvimde olmayan gün olamaz; sonraki ihbarname varken silinemez', async () => {
    const { id } = await mkThird({ ihbarname89_1_date: new Date(once(100)) });
    for (const servedOn of [once(-1), once(101)]) expect({ servedOn, kod: await kaydet(id, { ihbarnameType: '89_1', servedOn }) }).toEqual({ servedOn, kod: 'TEBLIG_GUNU_GECERSIZ' });
    expect((await post(`/third-parties/${id}/ihbarname`, { ihbarnameType: '89_1', servedOn: '2026-02-30' })).status).toBe(400);
    expect(await kaydet(id, { ihbarnameType: '89_1' })).toBe('TEBLIG_GUNU_GECERSIZ');
    expect(await kaydet(id, { ihbarnameType: '89_1', date: once(100), status: 'TEBLIG_EDILDI' })).toBe('TEBLIG_GUNU_EKSIK');
    expect(await kaydet(id, { ihbarnameType: '89_2', servedOn: once(40) })).toBe('IHBARNAME_TARIHI_EKSIK');
    expect(await kaydet(id, { ihbarnameType: '89_1', servedOn: once(95) })).toBe('KAYDEDİLDİ');
    expect(await kaydet(id, { ihbarnameType: '89_1', servedOn: null })).toBe('KAYDEDİLDİ'); // yanlış gün geri alınabilir
    expect(await kisi(id)).toMatchObject({ ihbarname89_1_status: 'GONDERILDI', ihbarname89_1_served_on: null });
    expect(await kaydet(id, { ihbarnameType: '89_1', servedOn: once(95) })).toBe('KAYDEDİLDİ');
    expect(await kaydet(id, { ihbarnameType: '89_2', date: once(70) })).toBe('KAYDEDİLDİ');
    expect(await kaydet(id, { ihbarnameType: '89_1', servedOn: null })).toBe('TEBLIG_GUNU_GECERSIZ');
    expect(await kaydet(id, { ihbarnameType: '89_1', servedOn: once(60) })).toBe('TEBLIG_GUNU_GECERSIZ');
  });

  it('belge kayıtlı üçüncü kişi ister: numarasız istek, başka dosyanın kişisi ve öteki büro kabul edilmez', async () => {
    const hazir = { ihbarname89_1_date: new Date(once(100)), ihbarname89_1_served_on: new Date(once(95)) };
    const bir = await mkThird(hazir);
    const iki = await mkThird(hazir);
    expect(await kod(belge(bir.caseId, undefined, 2))).toBe('UCUNCU_KISI_KAYDI_GEREKLI');
    expect(await kod(belge(bir.caseId, iki.id, 2))).toBe('UCUNCU_KISI_KAYDI_GEREKLI');
    expect((await post(`/third-parties/${bir.id}/ihbarname`, { ihbarnameType: '89_1', servedOn: once(94) }, 'baska')).status).toBe(404);
    expect((await kisi(bir.id)).ihbarname89_1_served_on).toEqual(new Date(`${once(95)}T00:00:00.000Z`));
  });

  it('ileri tarihli ihbarname ve cevap günü kaydedilmez (D05-03, D05-12)', async () => {
    const { id } = await mkThird({ ihbarname89_1_date: new Date(once(40)), ihbarname89_1_served_on: new Date(once(2)) });
    expect(await kaydet(id, { ihbarnameType: '89_2', date: once(-45) })).toBe('IHBARNAME_GUNU_GECERSIZ');
    expect(await kaydet(id, { ihbarnameType: '89_1', date: once(-1) })).toBe('IHBARNAME_GUNU_GECERSIZ');
    expect((await kisi(id)).ihbarname89_2_date).toBeNull();
    for (const responseDate of [once(-1), '2031-01-01', '2026-02-30']) {
      const res = await post(`/third-parties/${id}/response`, { responseDate, responseContent: 'Sentetik cevap' });
      expect({ responseDate, status: res.status }).toEqual({ responseDate, status: 400 });
    }
    expect((await kisi(id)).responseDate).toBeNull();
    expect((await post(`/third-parties/${id}/response`, { responseDate: once(0), responseContent: 'Sentetik cevap' })).status).toBe(201);
  });

  it('cevap, günü geldiğinde yürüyen ihbarnameye yazılır', async () => {
    const { id } = await mkThird({ ihbarname89_1_date: new Date(once(100)), ihbarname89_1_served_on: new Date(once(95)), ihbarname89_1_status: 'TEBLIG_EDILDI', ihbarname89_2_date: new Date(once(70)), ihbarname89_2_status: 'GONDERILDI' });
    expect((await post(`/third-parties/${id}/response`, { responseDate: once(90), responseContent: 'Sentetik cevap' })).status).toBe(201);
    expect(await kisi(id)).toMatchObject({ ihbarname89_1_status: 'CEVAP_ALINDI', ihbarname89_2_status: 'GONDERILDI' });
  });

  it('89 tebliğ günü düzelince bağlı görev uyarılır, vadesi değişmez; başka üçüncü kişinin görevine yazılmaz (D05-04)', async () => {
    const { caseId, id, name } = await mkThird({ ihbarname89_1_date: new Date(once(100)) });
    const gorev = (title: string, over: object = {}) => db.task.create({ data: { tenantId, caseId, title, status: 'PENDING', dueDate: new Date(once(1)), createdById: user.sahip, ...over } as never });
    const bagli = await gorev(`89/2 İhbarname Gönder - ${name}`);
    const elle = await gorev('89/2 süresini kontrol et');
    const ilgisiz = [await gorev('89/2 İhbarname Gönder - Sentetik Öteki Banka'), await gorev('Sentetik haciz talebi'), await gorev(`${name} ile görüş`, { status: 'COMPLETED' })];
    const uyarilar = (taskId: string) => db.taskServiceDateWarning.findMany({ where: { taskId }, orderBy: { createdAt: 'asc' } });

    expect((await post(`/third-parties/${id}/ihbarname`, { ihbarnameType: '89_1', servedOn: once(90) })).body.taskWarningNote).toBeNull(); // ilk giriş uyarı yazmaz
    const res = await post(`/third-parties/${id}/ihbarname`, { ihbarnameType: '89_1', servedOn: once(3) });
    expect([res.status, res.body.taskWarningNote]).toEqual([201, expect.stringContaining('2 açık görevin vadesi değişmedi')]);
    for (const row of [bagli, elle]) {
      expect(await uyarilar(row.id)).toMatchObject([{ previousDay: new Date(once(90)), newDay: new Date(once(3)), resolvedAt: null, createdById: user.sahip }]);
      expect((await db.task.findUniqueOrThrow({ where: { id: row.id } })).dueDate).toEqual(row.dueDate);
    }
    for (const row of ilgisiz) expect(await uyarilar(row.id)).toEqual([]);
    const goster = (iso: string) => iso.split('-').reverse().join('.');
    const [metin] = (await serviceDateWarningsOf(db, tenantId, [bagli])).get(bagli.id)!;
    expect(metin.text).toBe(`89/1 tebliğ günü düzeltildi: ${goster(once(90))} yerine ${goster(once(3))}. Bu görevin vadesi değişmedi; kontrol edin.`);

    // Gün silinip aynı güne dönülünce uyarı düşer
    expect(await kaydet(id, { ihbarnameType: '89_1', servedOn: null })).toBe('KAYDEDİLDİ');
    expect((await serviceDateWarningsOf(db, tenantId, [bagli])).get(bagli.id)).toHaveLength(1);
    expect(await kaydet(id, { ihbarnameType: '89_1', servedOn: once(90) })).toBe('KAYDEDİLDİ');
    expect((await serviceDateWarningsOf(db, tenantId, [bagli])).get(bagli.id)).toBeUndefined();
    expect((await uyarilar(bagli.id)).at(-1)).toMatchObject({ resolution: 'REVERTED' });
  });

  it('takvimi onaylanmamış büroda 89 süresinin yanında not çıkar (D05-10)', async () => {
    const { caseId } = await mkThird({ ihbarname89_1_date: new Date(once(10)), ihbarname89_1_served_on: new Date(once(1)) });
    const not = 'tatil takvimi henüz onaylanmadı';
    expect((await durum(caseId)).message).toContain(not);
    expect((await get(`/cases/${caseId}/ihbarname-summary`)).body.debtors[0].thirdParties[0].status.message).toContain(not);
  });

  it('ihbarname günü seçilebilir ve düzeltilebilir; ileri gün ve süresi dolmadan sonraki ihbarname kabul edilmez (D09-Y3)', async () => {
    const { caseId, id } = await mkThird();
    const gonder = (date?: string) => post(`/third-parties/${id}/send-next`, date ? { date } : {});
    expect((await gonder(once(-1))).body.message).toContain('ileri tarihli olamaz');
    expect((await gonder('2026-02-30')).status).toBe(400);
    expect((await kisi(id)).ihbarname89_1_date).toBeNull();
    expect((await gonder(once(40))).status).toBe(201);
    expect((await kisi(id)).ihbarname89_1_date).toEqual(new Date(`${once(40)}T00:00:00.000Z`));

    expect(await kaydet(id, { ihbarnameType: '89_1', date: once(-1) })).toBe('IHBARNAME_GUNU_GECERSIZ');
    expect(await kaydet(id, { ihbarnameType: '89_1', date: once(42) })).toBe('KAYDEDİLDİ');
    expect(await kaydet(id, { ihbarnameType: '89_1', servedOn: once(38) })).toBe('KAYDEDİLDİ');
    // 89/2 geriye dönük yazılırken de önceki ihbarnamenin süresi aranır
    expect((await gonder(once(35))).body.code).toBe('IHBARNAME_SURESI_DOLMADI');
    expect((await gonder(once(10))).status).toBe(201);
    expect(await durum(caseId)).toMatchObject({ currentStage: '89_2', nextAction: 'ENTER_SERVICE_DAY' });
  });

  it('üçüncü kişinin cevabı: gününe göre ilgili ihbarnameye yazılır, süreden sonra geldiyse söylenir, yanlış kayıt geri alınır (D09-Y2)', async () => {
    const { caseId, id } = await mkThird();
    const cevap = async (responseDate: string | null, responseContent?: string) => post(`/third-parties/${id}/response`, { responseDate, responseContent });
    expect((await cevap(once(1), 'Sentetik')).body.code).toBe('IHBARNAME_TARIHI_EKSIK');
    await db.thirdParty.update({ where: { id }, data: { ihbarname89_1_date: new Date(once(100)), ihbarname89_1_status: 'TEBLIG_EDILDI', ihbarname89_1_served_on: new Date(once(95)) } });
    for (const [gun, metin, kod] of [[once(-1), 'Sentetik', 'CEVAP_GUNU_GECERSIZ'], [once(101), 'Sentetik', 'CEVAP_GUNU_GECERSIZ'], [once(93), '  ', 'CEVAP_OZETI_EKSIK']] as const) {
      expect((await cevap(gun, metin)).body.code).toBe(kod);
    }
    expect((await post(`/third-parties/${id}/response`, { responseContent: 'Günsüz' })).status).toBe(400);
    expect(await kisi(id)).toMatchObject({ responseDate: null, ihbarname89_1_status: 'TEBLIG_EDILDI' });

    expect((await cevap(once(93), ' Borcu yoktur ')).status).toBe(201);
    expect(await kisi(id)).toMatchObject({ responseContent: 'Borcu yoktur', ihbarname89_1_status: 'CEVAP_ALINDI' });
    expect(await durum(caseId)).toMatchObject({ currentStage: 'COMPLETED', canProceed: false, message: 'Üçüncü şahıstan cevap alındı' });
    // İhbarname günü düzeltilirken cevap durumu kaybolmaz; cevaptan sonraya alınamaz
    expect(await kaydet(id, { ihbarnameType: '89_1', date: once(99) })).toBe('KAYDEDİLDİ');
    expect((await kisi(id)).ihbarname89_1_status).toBe('CEVAP_ALINDI');

    expect((await cevap(null)).status).toBe(201);
    expect(await kisi(id)).toMatchObject({ responseDate: null, responseContent: null, ihbarname89_1_status: 'TEBLIG_EDILDI' });
    expect(await durum(caseId)).toMatchObject({ canProceed: true, nextAction: 'SEND_89_2' });

    // 89/2 yazıldıktan sonra girilen, ama 89/2'den önceki günlü cevap birinci ihbarnameye aittir
    expect(await kaydet(id, { ihbarnameType: '89_2', date: once(50) })).toBe('KAYDEDİLDİ');
    expect((await cevap(once(60), 'Geç cevap')).status).toBe(201);
    expect(await kisi(id)).toMatchObject({ ihbarname89_1_status: 'CEVAP_ALINDI', ihbarname89_2_status: 'GONDERILDI' });
    // Geç cevap zinciri tamamlamaz, söylenir (İİK m. 89; D04-Y03)
    expect(await durum(caseId)).toMatchObject({ currentStage: '89_2', nextAction: 'ENTER_SERVICE_DAY', message: expect.stringContaining('günlü cevabı süresinde verilmemiş') });
    expect((await post(`/third-parties/${id}/response`, { responseDate: null }, 'baska')).status).toBe(404);
  });

  it('dış dosya haciz tarihiyle ve tarihsiz eklenir; tarih düzenlenir ve silinir (D09-Y1)', async () => {
    const { caseId } = await mkThird();
    const cd = await db.caseDebtor.findFirstOrThrow({ where: { caseId } });
    const temel = { externalOffice: 'Sentetik 5. İcra Dairesi', counterpartyName: 'Sentetik Karşı Borçlu', claimAmount: 15777.43, claimCurrency: 'TRY', notes: '' };
    const ekle = async (body: object) => { const res = await post(`/case-debtors/${cd.id}/external-cases`, { ...temel, ...body }); expect(res.status).toBe(201); return res.body; };
    const gunlu = await ekle({ externalCaseNo: '2024/1', attachedAt: once(30) });
    expect([gunlu.attachedAt, gunlu.attachmentStatus]).toEqual([`${once(30)}T00:00:00.000Z`, 'HACIZ_TALEP']);
    expect((await ekle({ externalCaseNo: '2024/2' })).attachedAt).toBeNull();
    const yaz = (attachedAt: unknown) => request(app.getHttpServer()).put(`/external-cases/${gunlu.id}`).set('x-test-user-id', user.sahip).send({ notes: 'Sentetik', attachedAt });
    expect((await yaz(once(20))).body.attachedAt).toBe(`${once(20)}T00:00:00.000Z`);
    expect((await yaz(undefined)).body.attachedAt).toBe(`${once(20)}T00:00:00.000Z`);
    expect((await yaz(null)).body.attachedAt).toBeNull();
    expect((await yaz('')).status).toBe(400);
    // İleri tarihli haciz kaydedilmez; bugün kabul edilir (VB-5)
    const ileri = await post(`/case-debtors/${cd.id}/external-cases`, { ...temel, externalCaseNo: '2024/3', attachedAt: once(-1) });
    const duzeltme = await yaz(once(-1));
    expect([ileri.status, ileri.body.code, duzeltme.status, duzeltme.body.code]).toEqual([400, 'HACIZ_TARIHI_GECERSIZ', 400, 'HACIZ_TARIHI_GECERSIZ']);
    expect(await db.externalCase.count({ where: { caseDebtorId: cd.id, externalCaseNo: '2024/3' } })).toBe(0);
    expect((await yaz(turkeyToday())).body.attachedAt).toBe(`${turkeyToday()}T00:00:00.000Z`);
  });

  it('zamanlayıcı ve gecikme listesi yalnız tebliğ gününden sayar', async () => {
    const eski = { ihbarname89_1_date: new Date(once(100)), ihbarname89_1_status: 'GONDERILDI' };
    const tebligsiz = await mkThird(eski);
    const yeni = await mkThird({ ...eski, ihbarname89_1_served_on: new Date(once(2)) });
    const dolmus = await mkThird({ ...eski, ihbarname89_1_served_on: new Date(once(90)) });
    const scheduler = zamanlayici();
    await scheduler.checkIhbarnameDeadlines();
    const gorev = async ({ caseId }: { caseId: string }) => (await db.task.findMany({ where: { caseId } })).map((task) => task.title);
    expect([await gorev(tebligsiz), await gorev(yeni), await gorev(dolmus)]).toEqual([[], [], [`89/2 İhbarname Gönder - ${dolmus.name}`]]);
    // Zamanlayıcı yeniden koşar: bekleyen de üzerinde çalışılan da ikinci kez açılmaz (D05-11)
    await scheduler.checkIhbarnameDeadlines();
    expect(await gorev(dolmus)).toHaveLength(1);
    await db.task.updateMany({ where: { caseId: dolmus.caseId }, data: { status: 'IN_PROGRESS' } });
    await scheduler.checkIhbarnameDeadlines();
    expect(await gorev(dolmus)).toHaveLength(1);
    const { body } = await get('/third-parties/overdue');
    const liste = (body as { id: string }[]).map((row) => row.id);
    expect([tebligsiz.id, yeni.id, dolmus.id].map((id) => liste.includes(id))).toEqual([false, false, true]);
  });

  it('aynı adlı üçüncü kişi iki borçluda varsa her biri için ayrı görev açılır; eski sürümün görevi sahibine sayılır (D05-Y1)', async () => {
    const gunler = { ihbarname89_1_date: new Date(once(100)), ihbarname89_1_served_on: new Date(once(90)) };
    const bir = await mkThird(gunler);
    const iki = await ikinciBorclu(bir.caseId, { ...gunler, name: bir.name });
    const { fileNumber } = await db.case.findUniqueOrThrow({ where: { id: bir.caseId } });
    // Eski sürümün açtığı, kaynağı yazılmamış görev İKİNCİ borçlunundur
    const title = `89/2 İhbarname Gönder - ${bir.name}`;
    const eski = await db.task.create({ data: { tenantId, caseId: bir.caseId, title, description: `${fileNumber} dosyasında ${iki.ad} için ${bir.name}'a 89/2 haciz ihbarnamesi gönderilmeli. Önceki ihbarname süresi doldu.`, status: 'IN_PROGRESS', dueDate: new Date(once(1)) } as never });
    const gorevler = () => db.task.findMany({ where: { caseId: bir.caseId }, orderBy: { createdAt: 'asc' } });
    for (let kosu = 0; kosu < 2; kosu++) {
      await zamanlayici().checkIhbarnameDeadlines();
      const rows = await gorevler();
      expect(rows.map((row) => row.title)).toEqual([title, title]);
      expect(rows[0].id).toBe(eski.id);
      expect(rows[1].description).toContain('Sentetik Borçlu Ltd. için');
    }
    // Yalnız ikinci borçlunun üçüncü kişisinde gün düzelir: birincinin görevine uyarı yazılmaz
    expect(await kaydet(iki.ucId!, { ihbarnameType: '89_1', servedOn: once(3) })).toBe('KAYDEDİLDİ');
    const [ilk, sonra] = await gorevler();
    expect([await uyariSayisi(ilk.id), await uyariSayisi(sonra.id)]).toEqual([1, 0]);
    // Görev kapanınca iş sürüyorsa yenisi açılır
    await db.task.update({ where: { id: sonra.id }, data: { status: 'COMPLETED' } });
    await zamanlayici().checkIhbarnameDeadlines();
    expect(await gorevler()).toHaveLength(3);
  });

  it('89 görevi gereksiz kalınca kart bunu söyler: süresinde cevap ve silinen üçüncü kişi; görev kendiliğinden kapanmaz (VB-3)', async () => {
    const gunler = { ihbarname89_1_date: new Date(once(100)), ihbarname89_1_served_on: new Date(once(90)) };
    const { caseId, id, name } = await mkThird(gunler);
    await zamanlayici().checkIhbarnameDeadlines();
    const gorev = await db.task.findFirstOrThrow({ where: { caseId } });
    // Eski sürümün görevi kaynağını taşımaz; aynı dosyadaki başka iş not almaz
    const kaynaksiz = await db.task.create({ data: { tenantId, caseId, title: gorev.title, status: 'PENDING', dueDate: new Date(once(1)) } as never });
    const ilgisiz = await db.task.create({ data: { tenantId, caseId, title: `${name} ile görüş`, status: 'PENDING', dueDate: new Date(once(1)) } as never });
    const notlar = async () => {
      const liste = (await get(`/tasks?caseId=${caseId}&limit=50`)).body.data as Array<{ id: string; status: string; noticeTaskNote?: string }>;
      return [gorev, kaynaksiz, ilgisiz].map((row) => liste.find((kart) => kart.id === row.id)!.noticeTaskNote ?? null);
    };
    const cevap = (responseDate: string | null) => post(`/third-parties/${id}/response`, { responseDate, ...(responseDate && { responseContent: 'Sentetik itiraz' }) });
    expect(await notlar()).toEqual([null, null, null]);

    expect((await cevap(once(86))).status).toBe(201);
    const goster = (iso: string) => iso.split('-').reverse().join('.');
    const gereksiz = `Üçüncü kişi 89/1 ihbarnamesine süresinde, ${goster(once(86))} günü cevap vermiş: 89/2 hazırlanamaz. Cevabı değerlendirin. Bu görev artık gerekmeyebilir; kontrol edip kapatın.`;
    expect(await notlar()).toEqual([gereksiz, gereksiz, null]);
    expect((await get(`/tasks/${gorev.id}`)).body).toMatchObject({ status: 'PENDING', noticeTaskNote: gereksiz });
    // Cevap silinirse ya da geç cevaba düzeltilirse iş sürer
    expect((await cevap(null)).status).toBe(201);
    expect(await notlar()).toEqual([null, null, null]);
    expect((await cevap(once(5))).status).toBe(201);
    expect(await notlar()).toEqual([null, null, null]);

    expect((await request(app.getHttpServer()).delete(`/third-parties/${id}`).set('x-test-user-id', user.sahip)).status).toBe(200);
    const silinmis = `Görevin üçüncü kişisi (${name}) bu dosyada artık kayıtlı değil. Bu görev artık gerekmeyebilir; kontrol edip kapatın.`;
    expect(await notlar()).toEqual([silinmis, silinmis, null]);
    await db.task.update({ where: { id: gorev.id }, data: { status: 'COMPLETED' } });
    expect((await notlar())[0]).toBeNull();
  });

  it('kaynağı yazılmamış 89 görevinde ad eşleşmiyorsa üçüncü kişinin silindiği söylenmez, kontrol istenir (VD-2)', async () => {
    const { caseId, id, name } = await mkThird({ ihbarname89_1_date: new Date(once(100)), ihbarname89_1_served_on: new Date(once(90)) });
    await zamanlayici().checkIhbarnameDeadlines();
    const kaynakli = await db.task.findFirstOrThrow({ where: { caseId } });
    const ac = (title: string) => db.task.create({ data: { tenantId, caseId, title, status: 'PENDING', dueDate: new Date(once(1)) } as never });
    const [eski, elle] = [await ac(kaynakli.title), await ac('89/2 İhbarname Gönder - Elle Yazılan Sentetik Kişi')];
    const not = async (taskId: string) => (await get(`/tasks/${taskId}`)).body.noticeTaskNote ?? null;
    const duzelt = await request(app.getHttpServer()).put(`/third-parties/${id}`).set('x-test-user-id', user.sahip).send({ name: `${name} A.Ş.` });
    expect([duzelt.status, duzelt.body.name]).toEqual([200, `${name} A.Ş.`]);
    const belirsiz = (ad: string) => `Görevde yazan üçüncü kişi adı (${ad}) bu dosyadaki kayıtların hiçbiriyle eşleşmiyor: ad sonradan düzeltilmiş ya da kayıt silinmiş olabilir. Görevi kapatmadan önce dosyanın üçüncü kişilerini kontrol edin.`;
    expect([await not(kaynakli.id), await not(eski.id), await not(elle.id)]).toEqual([null, belirsiz(name), belirsiz('Elle Yazılan Sentetik Kişi')]);
  });

  it('dış dosya takibinde aynı numara iki borçluda varsa iki görev açılır ve açıklama borçluyu yazar (D05-Y1)', async () => {
    const { caseId } = await mkThird();
    const ilk = await db.caseDebtor.findFirstOrThrow({ where: { caseId } });
    const iki = await ikinciBorclu(caseId);
    for (const caseDebtorId of [ilk.id, iki.cdId]) {
      await db.externalCase.create({ data: { tenantId, caseDebtorId, externalCaseNo: '2026/777', externalOffice: 'Sentetik İcra', counterpartyName: 'Sentetik Karşı Taraf', claimAmount: 777.43, attachmentStatus: 'HACIZ_KONDU', attachedAt: new Date(once(60)) } as never });
    }
    for (let kosu = 0; kosu < 2; kosu++) {
      await zamanlayici().checkExternalCaseFollowups();
      const metin = (await db.task.findMany({ where: { caseId } })).map((row) => row.description);
      expect(metin).toHaveLength(2);
      for (const ad of ['Sentetik Borçlu Ltd.', iki.ad]) expect(metin.filter((satir) => satir!.includes(ad))).toHaveLength(1);
    }
  });

  it('tebliğ günü kaydı tek bağlantıyla da tamamlanır: işlem içindeki denetim ikinci bağlantı istemez (D05-Y2)', async () => {
    const { id } = await mkThird({ ihbarname89_1_date: new Date(once(100)) });
    await withSingleConnectionApp(() => buildScopeApp(() => db, [CaseModule, DebtorModule]), async (dar) => {
      const res = await request(dar.getHttpServer()).post(`/third-parties/${id}/ihbarname`).set('x-test-user-id', user.sahip).send({ ihbarnameType: '89_1', servedOn: once(90) });
      expect(res.status).toBe(201);
    });
  });

  it('ihbarnamesi olmayan ya da ihbarnameden önceki güne yazılan cevap reddedilir (D05-Y3)', async () => {
    const cevap = async (id: string, gun: number) => { const res = await post(`/third-parties/${id}/response`, { responseDate: once(gun), responseContent: 'Sentetik cevap' }); return [res.status, res.body.code ?? null]; };
    const bos = await mkThird();
    expect(await cevap(bos.id, 5)).toEqual([400, 'IHBARNAME_TARIHI_EKSIK']);
    const { id } = await mkThird({ ihbarname89_1_date: new Date(once(30)), ihbarname89_1_served_on: new Date(once(25)) });
    expect(await cevap(id, 31)).toEqual([400, 'CEVAP_GUNU_GECERSIZ']);
    for (const kayit of [bos.id, id]) expect((await kisi(kayit)).responseDate).toBeNull();
    expect(await cevap(id, 26)).toEqual([400, 'CEVAP_GUNU_GECERSIZ']); // ihbarnameden sonra, tebliğden önce (D04-19)
    for (const kayit of [bos.id, id]) expect((await kisi(kayit)).responseDate).toBeNull();
    expect(await cevap(id, 25)).toEqual([201, null]);
  });

  it('adı başka adın içinde geçen üçüncü kişide yalnız kendi görevi uyarılır (D05-Y4)', async () => {
    const { caseId, id, name } = await mkThird({ ihbarname89_1_date: new Date(once(100)), ihbarname89_1_served_on: new Date(once(90)) });
    const { caseDebtorId } = await kisi(id);
    await db.thirdParty.create({ data: { tenantId, caseDebtorId, type: 'BANKA', name: `${name} Katılım`, address: 'Sentetik adres' } as never });
    const gorev = (title: string) => db.task.create({ data: { tenantId, caseId, title, status: 'PENDING', dueDate: new Date(once(1)) } as never });
    const kendi = [await gorev(`89/2 İhbarname Gönder - ${name}`), await gorev(`${name} ile görüş`), await gorev(`${name} ve ${name} Katılım listesi`)];
    const oteki = [await gorev(`89/2 İhbarname Gönder - ${name} Katılım`), await gorev(`${name} Katılım ile görüş`), await gorev(`89/2 süresi: ${name} Katılım`)];
    const res = await post(`/third-parties/${id}/ihbarname`, { ihbarnameType: '89_1', servedOn: once(3) });
    expect([res.status, res.body.taskWarningNote]).toEqual([201, expect.stringContaining('3 açık görevin')]);
    for (const row of kendi) expect([row.title, await uyariSayisi(row.id)]).toEqual([row.title, 1]);
    for (const row of oteki) expect([row.title, await uyariSayisi(row.id)]).toEqual([row.title, 0]);
  });
});

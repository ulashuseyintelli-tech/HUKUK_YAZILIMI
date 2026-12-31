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
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { turkeyToday } from '../../../common/turkey-calendar';
import { CaseModule } from '../../case/case.module';
import { CaseDebtorLifecycleGuardService } from '../../case-debtor-lifecycle-guard/case-debtor-lifecycle-guard.service';
import { DocumentModule } from '../../document/document.module';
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
    app = await buildScopeApp(() => db, [CaseModule, DebtorModule, DocumentModule]);
    for (const id of [tenantId, other]) {
      await db.tenant.create({ data: { id, name: id, slug: id } });
      await db.office.create({ data: { tenantId: id, name: 'Sentetik ofis' } });
    }
    const mkUser = async (name: string, tenant: string) => (await db.user.create({ data: { tenantId: tenant, email: `${name}-${suffix}@example.test`, name: 'Sentetik', surname: name, role: 'ADMIN' } })).id;
    Object.assign(user, { sahip: await mkUser('sahip', tenantId), baska: await mkUser('baska', other) });
    clientId = (await db.client.create({ data: { tenantId, type: 'COMPANY', companyName: 'Sentetik Alacaklı A.Ş.', displayName: 'Sentetik Alacaklı A.Ş.', vkn: '1234567890' } as never })).id;
    debtorId = (await db.debtor.create({ data: { tenantId, type: 'COMPANY', name: 'Sentetik Borçlu Ltd.' } as never })).id;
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

  it('89/3 için iki tebliğ günü de aranır; belge muhatabı ve günleri kayıttan basar', async () => {
    const { caseId, id, name } = await mkThird({ ihbarname89_1_date: new Date(once(100)), ihbarname89_1_served_on: new Date(once(95)), ihbarname89_2_date: new Date(once(70)) });
    expect(await kod(belge(caseId, id, 3))).toBe('TEBLIG_GUNU_EKSIK');
    expect(await kaydet(id, { ihbarnameType: '89_3', date: once(50) })).toBe('TEBLIG_GUNU_EKSIK');
    expect(await kaydet(id, { ihbarnameType: '89_2', servedOn: once(65) })).toBe('KAYDEDİLDİ');
    const res = await belge(caseId, id, 3);
    expect(res.status).toBe(201);
    const text = stripWhitespace(extractPdfText(res.body as Buffer).text);
    const goster = (iso: string) => iso.split('-').reverse().join('.');
    for (const part of [name, goster(once(100)), goster(once(70))]) expect(text).toContain(stripWhitespace(part));
    expect(text).not.toContain(goster(once(60))); // istekteki gün basılmaz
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
    expect((await cevap(once(1), 'Sentetik')).body.code).toBe('CEVAP_KAYDEDILEMEZ'); // ihbarname yok
    await db.thirdParty.update({ where: { id }, data: { ihbarname89_1_date: new Date(once(100)), ihbarname89_1_status: 'TEBLIG_EDILDI', ihbarname89_1_served_on: new Date(once(95)) } });
    for (const [gun, metin] of [[once(-1), 'Sentetik'], [once(101), 'Sentetik'], [once(93), '  ']] as const) {
      expect((await cevap(gun, metin)).body.code).toBe('CEVAP_KAYDEDILEMEZ');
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
    expect((await durum(caseId)).message).toMatch(/^Üçüncü şahıstan cevap alındı\. Cevap, 89\/1 süresinin son gününden \(\d\d\.\d\d\.\d{4}\) sonra gelmiş/);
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
  });

  it('zamanlayıcı ve gecikme listesi yalnız tebliğ gününden sayar', async () => {
    const eski = { ihbarname89_1_date: new Date(once(100)), ihbarname89_1_status: 'GONDERILDI' };
    const tebligsiz = await mkThird(eski);
    const yeni = await mkThird({ ...eski, ihbarname89_1_served_on: new Date(once(2)) });
    const dolmus = await mkThird({ ...eski, ihbarname89_1_served_on: new Date(once(90)) });
    const scheduler = new SchedulerService(db as never, { record: () => undefined } as never, undefined!, undefined!, new CaseDebtorLifecycleGuardService(db as never), undefined!);
    await scheduler.checkIhbarnameDeadlines();
    const gorev = async ({ caseId }: { caseId: string }) => (await db.task.findMany({ where: { caseId } })).map((task) => task.title);
    expect([await gorev(tebligsiz), await gorev(yeni), await gorev(dolmus)]).toEqual([[], [], [`89/2 İhbarname Gönder - ${dolmus.name}`]]);
    const { body } = await get('/third-parties/overdue');
    const liste = (body as { id: string }[]).map((row) => row.id);
    expect([tebligsiz.id, yeni.id, dolmus.id].map((id) => liste.includes(id))).toEqual([false, false, true]);
  });
});

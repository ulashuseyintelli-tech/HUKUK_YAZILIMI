// CaseModule grafiği `pdf-poppler`'ı yükler; paket Linux'ta yükleme anında process.exit(1) verir
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { SENTETIK_DOGRULAMA, SENTETIK_ORAN_SONU, sentetikOranYaz } from '../../../../../test/sentetik-oran-satirlari';
import { grantClientFinance, revokeClientFinance } from '../../../../../test/finance-access';
import { resolveTestDatabaseUrl } from '../../../../../test/test-db-env';
import { StorageModule } from '../../../../common/storage/storage.module';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { CaseInstrumentModule } from '../../../case-instrument/case-instrument.module';
import { CaseModule } from '../../../case/case.module';
import { ErrorLogModule } from '../../../error-log/error-log.module';
import { MetricsRegistryModule } from '../../../metrics-registry/metrics-registry.module';

/**
 * K-07 / K-08: Hesap Özeti motorun sonucunu okur. Gerçek HTTP + gerçek oran tablosu + tek kullanımlık PostgreSQL.
 * Oranlar ve tutarlar sentetik.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error('ENGINE-ACCOUNT DB gate blocked: CI requires an approved TEST_DATABASE_URL.');
const describeWithDisposableDb = TEST_DB_URL ? describe : describe.skip;
const day = (value: string) => new Date(`${value}T00:00:00.000Z`);

class DbUserIdentityGuard implements CanActivate {
  constructor(private readonly db: () => PrismaClient) {}
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const user = await this.db().user.findUnique({ where: { id: String(req.headers['x-test-user-id']) }, include: { tenant: true } });
    if (!user) throw new UnauthorizedException();
    req.user = user;
    return true;
  }
}

describeWithDisposableDb('Hesap Özeti motor dökümü — HTTP + PostgreSQL', () => {
  jest.setTimeout(120_000);
  let prisma: PrismaClient;
  let app: INestApplication;
  const suffix = randomUUID().slice(0, 8);
  const tenantId = `test-ci-engacc-${suffix}`;
  let officeId: string;
  let userId: string;
  let clientId: string;

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }), StorageModule, ErrorLogModule, MetricsRegistryModule, CaseModule, CaseInstrumentModule],
    }).overrideGuard(JwtAuthGuard).useValue(new DbUserIdentityGuard(() => prisma)).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    await prisma.tenant.create({ data: { id: tenantId, name: 'CI ENGACC', slug: tenantId } });
    officeId = (await prisma.office.create({ data: { tenantId, name: 'CI ENGACC Büro' } })).id;
    userId = (await prisma.user.create({ data: { tenantId, role: 'ADMIN', email: `engacc-${suffix}@example.test`, name: 'Sentetik', surname: 'Admin' } })).id;
    // Soru 17-B: mali bilgi okuyan kişinin müvekkil izni açıkça verilir.
    clientId = (await prisma.client.create({ data: { tenantId, type: 'COMPANY', name: 'Sentetik müvekkil' } as never })).id;
    await grantClientFinance(prisma, tenantId, userId, clientId);
    await sentetikOranYaz(prisma, {
      data: [
        { ...SENTETIK_DOGRULAMA, tenantId: officeId, interestType: 'LEGAL_3095', validFrom: day('2026-01-01'), validTo: day('2026-01-31'), annualRate: 0.365, source: 'MANUAL', sourceRef: 'Sentetik karar 1', versionHash: `a-${suffix}` },
        { ...SENTETIK_DOGRULAMA, tenantId: officeId, interestType: 'LEGAL_3095', validFrom: day('2026-02-01'), validTo: SENTETIK_ORAN_SONU, annualRate: 0.73, source: 'MANUAL', sourceRef: 'Sentetik karar 2', versionHash: `b-${suffix}` },
      ],
    });
  });

  afterAll(async () => {
    await app?.close();
    await prisma.rateSchedule.deleteMany({ where: { tenantId: officeId } }).catch(() => undefined);
    await prisma.tenant.deleteMany({ where: { id: tenantId } }).catch(() => undefined);
    await prisma.$disconnect();
  });

  async function openCase(startDate: string | null, provenance: string | null = 'CONTRACTUAL_DUE_DATE') {
    const legalCase = await prisma.case.create({
      data: { tenantId, fileNumber: `EA-${randomUUID().slice(0, 8)}`, type: 'GENERAL_EXECUTION', caseDate: day('2026-02-01'), principalAmount: 1000, clientId },
    });
    await prisma.claimItem.create({
      data: {
        tenantId, caseId: legalCase.id, itemType: 'PRINCIPAL', description: 'Sentetik fatura', amount: 1000, originalAmount: 1000, demandedAmount: 1000, currency: 'TRY',
        interestAccrualStatus: 'ACCRUES', interestType: 'YASAL', interestTypeCode: 'LEGAL_3095', interestStartDate: startDate ? day(startDate) : null, interestStartDateProvenance: provenance,
      } as never,
    });
    return legalCase.id;
  }
  const summary = async (caseId: string, date: string) => {
    const res = await request(app.getHttpServer()).get(`/cases/${caseId}/calculation-summary`).query({ date }).set('x-test-user-id', userId);
    expect(res.status).toBe(200);
    return res.body.motorHesabi;
  };

  it('dönemler, oran satırının kaynağı ve toplam borç gerçek oran tablosundan gelir; gün değişince sonuç değişir', async () => {
    const caseId = await openCase('2026-01-01');
    const first = await summary(caseId, '2026-03-02');
    expect(first.durum).toBe('HESAPLANDI');
    expect(first.paraBirimleri[0]).toMatchObject({ asilAlacak: 1000, takipOncesiFaiz: 31, takipSonrasiFaiz: 58, toplamFaiz: 89, toplamBorc: 1089, kalanBorc: 1089 });
    expect(first.paraBirimleri[0].donemler.map((p: any) => [p.gun, p.oranYuzde, p.matrah, p.tutar, p.kaynak])).toEqual([
      [31, 36.5, 1000, 31, 'Sentetik karar 1'],
      [29, 73, 1000, 58, 'Sentetik karar 2'],
    ]);
    expect(first.paraBirimleri[0].donemler[0].oranSatirlari).toEqual([expect.objectContaining({ kaynak: 'Sentetik karar 1', baglanti: SENTETIK_DOGRULAMA.sourceUrl, dogrulamaGunu: '2026-01-01' })]);
    // Oran değişikliği boşluk değildir: önceki oranın son günü ile yeni oranın ilk günü ardışık
    expect(first.paraBirimleri[0].uyarilar).toEqual([]);
    const second = await summary(caseId, '2026-03-12');
    expect(second.hesapGunu).toBe('2026-03-12');
    expect(second.paraBirimleri[0].toplamFaiz).toBe(109);
  });

  it('faiz takipten önce başlıyor ve başlangıcın dayanağı seçilmemişse tutar yazılmaz; dayanak seçilince hesaplanır', async () => {
    const caseId = await openCase('2026-01-01', null);
    const stopped = (await summary(caseId, '2026-03-02')).paraBirimleri[0];
    expect(stopped.nedenler.map((neden: any) => neden.kod)).toContain('PRE_FILING_START_UNCONFIRMED');
    expect(stopped.toplamFaiz ?? null).toBeNull();
    await prisma.claimItem.updateMany({ where: { caseId }, data: { interestStartDateProvenance: 'DEFAULT_NOTICE_DATE' } });
    expect((await summary(caseId, '2026-03-02')).paraBirimleri[0].toplamFaiz).toBe(89);
  });

  it('takvimde olmayan hesap günü 400 alır, ileri kaydırılmaz', async () => {
    const caseId = await openCase('2026-01-01');
    for (const path of [`/cases/${caseId}/calculation-summary?date=2026-02-30`, `/interest-engine/case/${caseId}/balance?asOfDate=2026-02-30`]) {
      const res = await request(app.getHttpServer()).get(path).set('x-test-user-id', userId);
      expect({ status: res.status, code: res.body.code }).toEqual({ status: 400, code: 'INVALID_DATE' });
    }
  });

  it('açılmış dosyada çekin ibraz günü yazılınca duran hesap çalışır; başlangıç ibrazdan önceyse yine durur; eski ve yeni gün denetimde', async () => {
    const caseId = await openCase('2026-01-10');
    const check = await prisma.caseInstrument.create({ data: { tenantId, caseId, instrumentType: 'CEK', serialNo: 'SENTETIK-1', amount: 1000, issueDate: day('2026-01-05') } });
    await prisma.claimItem.updateMany({ where: { caseId }, data: { instrumentId: check.id } });
    const codes = async () => (await summary(caseId, '2026-03-02')).paraBirimleri[0].nedenler.map((neden: any) => neden.kod);
    const write = (body: object, id = check.id) => request(app.getHttpServer()).put(`/case-instruments/${id}/presentment-day`).set('x-test-user-id', userId).send(body);
    const sourceReference = 'Sentetik banka şerhi';
    expect(await codes()).toContain('CHECK_PRESENTMENT_MISSING');

    for (const body of [{ presentmentDate: '2026-01-08' }, { presentmentDate: '2026-02-30', sourceReference }, { presentmentDate: '2999-01-01', sourceReference }, { presentmentDate: '', sourceReference }]) {
      expect((await write(body)).status).toBe(400);
    }
    expect((await prisma.caseInstrument.findUniqueOrThrow({ where: { id: check.id } })).presentmentDate).toBeNull();

    expect((await write({ presentmentDate: '2026-01-10', sourceReference })).status).toBe(200);
    expect((await summary(caseId, '2026-03-02')).durum).toBe('HESAPLANDI');
    // S32: yazılmış günün değişikliği doğrudan uygulanmaz; gerekçesiz istek reddedilir, gerekçeli istek onaya gider ve hesap değişmez
    expect((await write({ presentmentDate: '2026-01-20', sourceReference })).body.code).toBe('IBRAZ_GUNU_GEREKCE_GEREKLI');
    expect((await write({ presentmentDate: '2026-01-20', sourceReference, changeReason: 'Sentetik düzeltme' })).status).toBe(202);
    expect((await summary(caseId, '2026-03-02')).durum).toBe('HESAPLANDI');
    await prisma.caseInstrument.update({ where: { id: check.id }, data: { presentmentDate: day('2026-01-20') } });
    expect(await codes()).toContain('CHECK_START_BEFORE_PRESENTMENT');
    const audit = await prisma.auditLog.findMany({ where: { tenantId, action: 'CHECK_PRESENTMENT_DAY_SET', entityId: check.id }, orderBy: { createdAt: 'asc' } });
    expect(audit.map((row) => row.metadata)).toEqual([
      { caseId, oncekiGun: null, oncekiDayanak: null, yeniGun: '2026-01-10', dayanak: sourceReference },
    ]);

    // Genel güncelleme ucu ibraz gününü yazmaz (GG-3): dayanak, ileri gün, yalnız çek, mali izin ve denetim kuralları atlanmasın
    const generic = (body: object, id = check.id) => request(app.getHttpServer()).put(`/case-instruments/${id}`).set('x-test-user-id', userId).send(body);
    for (const presentmentDate of ['2026-01-12', '2099-01-01', null]) {
      const res = await generic({ presentmentDate, notes: 'Sentetik not' });
      expect([res.status, res.body.code]).toEqual([400, 'IBRAZ_GUNU_AYRI_YAZILIR']);
    }
    expect(await prisma.caseInstrument.findUniqueOrThrow({ where: { id: check.id }, select: { presentmentDate: true, notes: true } })).toEqual({ presentmentDate: day('2026-01-20'), notes: null });
    expect((await generic({ notes: 'Sentetik not' })).status).toBe(200); // öteki alanlar bu uçtan yazılır

    // Senede yazılmaz; mali izni olmayan kişi yazamaz
    const note = await prisma.caseInstrument.create({ data: { tenantId, caseId, instrumentType: 'SENET', serialNo: 'SENTETIK-2', amount: 1000, issueDate: day('2026-01-05') } });
    expect((await write({ presentmentDate: '2026-01-10', sourceReference }, note.id)).status).toBe(400);
    expect((await generic({ presentmentDate: '2026-01-10' }, note.id)).body.code).toBe('IBRAZ_GUNU_AYRI_YAZILIR');
    await revokeClientFinance(prisma, tenantId, userId);
    try {
      expect((await write({ presentmentDate: '2026-01-10', sourceReference })).body.code).toBe('CLIENT_FINANCE_SCOPE_DENIED');
      expect((await generic({ presentmentDate: '2026-01-10' })).body.code).toBe('IBRAZ_GUNU_AYRI_YAZILIR');
    } finally {
      await grantClientFinance(prisma, tenantId, userId, clientId);
    }
  });

  it('çek ilk kaydedilirken yazılan ibraz günü de aynı kurallardan geçer: gerçek gün, dayanak, yalnız çek, mali izin, denetim kaydı', async () => {
    const caseId = await openCase('2026-01-10');
    const sourceReference = 'Sentetik banka şerhi';
    const base = { caseId, instrumentType: 'CEK', serialNo: 'SENTETIK-3', issueDate: '2026-01-05', amount: 1000 };
    const create = (body: object) => request(app.getHttpServer()).post('/case-instruments').set('x-test-user-id', userId).send({ ...base, ...body });
    const count = () => prisma.caseInstrument.count({ where: { caseId } });

    for (const body of [
      { presentmentDate: '2026-01-10' }, { presentmentDate: '2026-01-10', sourceReference: ' a ' }, { presentmentDate: '2026-01-10', sourceReference: 5 },
      { presentmentDate: '2026-02-30', sourceReference }, { presentmentDate: '2999-01-01', sourceReference }, { presentmentDate: '2026-01-10T00:00:00.000Z', sourceReference },
      { presentmentDate: 20260110, sourceReference }, { presentmentDate: '2026-01-10', sourceReference, instrumentType: 'SENET' },
    ]) {
      expect({ body, status: (await create(body)).status }).toEqual({ body, status: 400 });
    }
    await revokeClientFinance(prisma, tenantId, userId);
    try {
      expect((await create({ presentmentDate: '2026-01-10', sourceReference })).body.code).toBe('CLIENT_FINANCE_SCOPE_DENIED');
      expect(await count()).toBe(0);
      expect((await create({ serialNo: 'SENTETIK-4' })).status).toBe(201); // ibraz günü yazılmayan kayıt önceki gibidir
    } finally {
      await grantClientFinance(prisma, tenantId, userId, clientId);
    }

    const saved = await create({ presentmentDate: '2026-01-10', sourceReference });
    expect([saved.status, saved.body.presentmentDate]).toEqual([201, '2026-01-10T00:00:00.000Z']);
    const audit = await prisma.auditLog.findMany({ where: { tenantId, action: 'CHECK_PRESENTMENT_DAY_SET', entityId: saved.body.id } });
    expect(audit.map((row) => [row.userId, row.metadata])).toEqual([[userId, { caseId, oncekiGun: null, oncekiDayanak: null, yeniGun: '2026-01-10', dayanak: sourceReference }]]);
  });

  it('faiz başlangıcı yoksa tutar yerine gerekçe döner', async () => {
    const account = await summary(await openCase(null), '2026-03-02');
    expect(account.durum).toBe('HESAPLANMADI');
    expect(account.paraBirimleri[0]).toMatchObject({ toplamFaiz: null, toplamBorc: null, kalanBorc: null });
    expect(account.paraBirimleri[0].gerekceler.join(' ')).toContain('faiz başlangıç günü yok');
  });
});

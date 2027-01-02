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
import { grantClientFinance } from '../../../../../test/finance-access';
import { resolveTestDatabaseUrl } from '../../../../../test/test-db-env';
import { StorageModule } from '../../../../common/storage/storage.module';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { CaseModule } from '../../../case/case.module';
import { ErrorLogModule } from '../../../error-log/error-log.module';
import * as holdReader from '../../orchestration/claim-formation-policy-hold.reader';
import { CalculationRecordService } from '../calculation-record.service';
import { MetricsRegistryModule } from '../../../metrics-registry/metrics-registry.module';

/**
 * K-14: hesap kaydı değiştirilemez; eski-yeni farkı yazmadan gösterilir. Gerçek HTTP + gerçek oran tablosu + tek kullanımlık
 * PostgreSQL. Oranlar ve tutarlar sentetik.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error('CALCULATION-RECORD DB gate blocked: CI requires an approved TEST_DATABASE_URL.');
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

describeWithDisposableDb('Hesap kaydı — HTTP + PostgreSQL', () => {
  jest.setTimeout(120_000);
  let prisma: PrismaClient;
  let app: INestApplication;
  const suffix = randomUUID().slice(0, 8);
  const tenantId = `test-ci-calcrec-${suffix}`;
  let officeId: string;
  let userId: string;
  let clientId: string;
  let otherUserId: string;
  let service: CalculationRecordService;

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }), StorageModule, ErrorLogModule, MetricsRegistryModule, CaseModule],
    }).overrideGuard(JwtAuthGuard).useValue(new DbUserIdentityGuard(() => prisma)).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    service = app.get(CalculationRecordService, { strict: false });
    await prisma.tenant.create({ data: { id: tenantId, name: 'CI CALCREC', slug: tenantId } });
    officeId = (await prisma.office.create({ data: { tenantId, name: 'CI CALCREC Büro' } })).id;
    userId = (await prisma.user.create({ data: { tenantId, role: 'ADMIN', email: `calcrec-${suffix}@example.test`, name: 'Sentetik', surname: 'Admin' } })).id;
    // Soru 17-B: mali bilgi okuyan kişinin müvekkil izni açıkça verilir.
    clientId = (await prisma.client.create({ data: { tenantId, type: 'COMPANY', name: 'Sentetik müvekkil' } as never })).id;
    await grantClientFinance(prisma, tenantId, userId, clientId);
    await prisma.tenant.create({ data: { id: `${tenantId}-b`, name: 'CI CALCREC B', slug: `${tenantId}-b` } });
    otherUserId = (await prisma.user.create({ data: { tenantId: `${tenantId}-b`, role: 'ADMIN', email: `calcrec-b-${suffix}@example.test`, name: 'Sentetik', surname: 'Admin' } })).id;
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
    await prisma.tenant.deleteMany({ where: { id: { in: [tenantId, `${tenantId}-b`] } } }).catch(() => undefined);
    await prisma.$disconnect();
  });

  async function openCase(startDate: string | null = '2026-01-01') {
    const legalCase = await prisma.case.create({
      data: { tenantId, fileNumber: `HK-${randomUUID().slice(0, 8)}`, type: 'GENERAL_EXECUTION', caseDate: day('2026-02-01'), principalAmount: 1000, clientId },
    });
    const item = await prisma.claimItem.create({
      data: {
        tenantId, caseId: legalCase.id, itemType: 'PRINCIPAL', description: 'Sentetik fatura', amount: 1000, originalAmount: 1000, demandedAmount: 1000, currency: 'TRY',
        interestAccrualStatus: 'ACCRUES', interestType: 'YASAL', interestTypeCode: 'LEGAL_3095', interestStartDate: startDate ? day(startDate) : null, interestStartDateProvenance: 'CONTRACTUAL_DUE_DATE',
      } as never,
    });
    return { caseId: legalCase.id, itemId: item.id };
  }
  const get = (path: string, user = userId) => request(app.getHttpServer()).get(path).set('x-test-user-id', user);
  const save = (caseId: string) => service.record({ tenantId, caseId, hesapGunu: '2026-03-02', amac: 'TAKIP_TALEBI', referansId: 'belge-1', actorUserId: userId });

  it('kayıt girdiyi, oran satırlarını, dönemleri, sürümleri ve sonucu taşır', async () => {
    const { caseId, itemId } = await openCase();
    const saved = await save(caseId);
    const res = await get(`/interest-engine/records/${saved.id}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ caseId, purpose: 'TAKIP_TALEBI', referenceId: 'belge-1', status: 'HESAPLANDI', createdById: userId });
    expect(res.body.calculationDate).toContain('2026-03-02');
    expect([res.body.engineVersion, res.body.ruleVersion, res.body.rateTableVersion].every(Boolean)).toBe(true);
    expect(res.body.input.alacaklar.map((row: any) => [row.id, row.interestTypeCode, Number(row.amount)])).toEqual([[itemId, 'LEGAL_3095', 1000]]);
    // Oranın doğrulama ve kaynak bilgisi kayıtta durur
    for (const row of res.body.rateRows) expect(row).toMatchObject({ status: 'DOGRULANDI', sourceUrl: SENTETIK_DOGRULAMA.sourceUrl, verificationMethod: 'SENTETIK_TEST', verifiedAt: expect.stringContaining('2026-01-01') });
    expect(res.body.input.dosya.caseDate).toContain('2026-02-01');
    expect(res.body.rateRows.map((row: any) => row.sourceRef).sort()).toEqual(['Sentetik karar 1', 'Sentetik karar 2']);
    expect(res.body.result.paraBirimleri[0]).toMatchObject({ toplamFaiz: 89, toplamBorc: 1089 });
    expect(res.body.result.paraBirimleri[0].donemler).toHaveLength(2);
    expect((await get(`/interest-engine/records?caseId=${caseId}`)).body.map((row: any) => row.id)).toEqual([saved.id]);
  });

  it('veritabanı değiştirmeyi, silmeyi ve başka kiracı adına yazmayı reddeder; dosya silinince kayıt birlikte gider', async () => {
    const { caseId } = await openCase();
    const saved = await save(caseId);
    await expect(prisma.interestCalculationRecord.update({ where: { id: saved.id }, data: { status: 'KISMEN' } })).rejects.toThrow(/immutable/);
    // E-11: satır tetikleyicisi toplu boşaltmada çalışmaz; tablo ayrıca korunur
    await expect(prisma.$executeRawUnsafe('TRUNCATE "InterestCalculationRecord"')).rejects.toThrow(/cannot be truncated/);
    await expect(prisma.interestCalculationRecord.delete({ where: { id: saved.id } })).rejects.toThrow(/cannot be deleted/);
    const { id: _id, createdAt: _at, ...copy } = saved;
    await expect(prisma.interestCalculationRecord.create({ data: { ...copy, tenantId: `${tenantId}-b` } as never })).rejects.toThrow(/tenant must match/);
    expect(await prisma.interestCalculationRecord.findUnique({ where: { id: saved.id } })).toEqual(saved);
    await prisma.case.delete({ where: { id: caseId } });
    expect(await prisma.interestCalculationRecord.findUnique({ where: { id: saved.id } })).toBeNull();
  });

  it('başka kiracı kaydı, farkı ve listeyi göremez; onun adına kayıt da açılamaz', async () => {
    const { caseId } = await openCase();
    const saved = await save(caseId);
    expect((await get(`/interest-engine/records/${saved.id}`, otherUserId)).status).toBe(404);
    expect((await get(`/interest-engine/records/${saved.id}/diff`, otherUserId)).status).toBe(404);
    expect((await get(`/interest-engine/records?caseId=${caseId}`, otherUserId)).body).toEqual([]);
    await expect(service.record({ tenantId: `${tenantId}-b`, caseId, hesapGunu: '2026-03-02', amac: 'X' })).rejects.toThrow('Takip bulunamadı');
  });

  it('girdi değişince fark yazmadan gösterilir; saklanan kayıt aynı kalır', async () => {
    const { caseId, itemId } = await openCase();
    const saved = await save(caseId);
    const same = (await get(`/interest-engine/records/${saved.id}/diff`)).body;
    expect(same).toMatchObject({ sonucDegisti: false, tutarFarklari: [], degisenGirdiler: [], oranSatirlariDegisti: false, surumler: [] });

    await prisma.claimItem.update({ where: { id: itemId }, data: { interestStartDate: day('2026-02-01') } });
    const changed = (await get(`/interest-engine/records/${saved.id}/diff`)).body;
    expect(changed).toMatchObject({ sonucDegisti: true, degisenGirdiler: ['alacaklar'], oranSatirlariDegisti: true, hesapGunu: '2026-03-02' });
    expect(changed.tutarFarklari).toContainEqual({ paraBirimi: 'TRY', alan: 'toplamFaiz', eski: 89, yeni: 58, fark: -31 });
    expect(await prisma.interestCalculationRecord.findMany({ where: { caseId } })).toEqual([saved]);
  });

  // E-10: tabloya sonradan eklenen boş sütun eski kayıtta "girdi değişti" görünmez; dolu ise görünür
  it('kayıtta olmayan alan bugün boşsa fark sayılmaz, doluysa sayılır', async () => {
    const { caseId } = await openCase();
    const { id: _id, createdAt: _at, ...saved } = await save(caseId);
    const without = async (field: string) => {
      const input = JSON.parse(JSON.stringify(saved.input));
      delete input.alacaklar[0][field];
      const older = await prisma.interestCalculationRecord.create({ data: { ...saved, input } as never });
      return (await get(`/interest-engine/records/${older.id}/diff`)).body.degisenGirdiler;
    };
    expect(await without('interestRate')).toEqual([]);
    expect(await without('interestTypeCode')).toEqual(['alacaklar']);
  });

  it('kayıtlı faiz ve aşan / sonraki tahsilat kayıtta da yazar; bu alanları taşımayan eski kayıt fark göstermez (E-1, E-3, E-5)', async () => {
    const { caseId } = await openCase();
    const base = { tenantId, caseId, currency: 'TRY', description: 'Sentetik' };
    await prisma.claimItem.createMany({
      data: [
        { ...base, itemType: 'PRE_INTEREST', amount: 250, originalAmount: 250, demandedAmount: 250 },
        { ...base, itemType: 'EXPENSE', amount: 100, originalAmount: 100, demandedAmount: 100, interestAccrualStatus: 'ACCRUES', interestType: 'YASAL', interestTypeCode: 'LEGAL_3095', interestStartDate: day('2026-01-01') },
      ] as never,
    });
    const pay = (date: string, amount: number) => prisma.ledgerEntry.create({ data: { tenantId, caseId, entryType: 'PAYMENT', amount, currency: 'TRY', entryDate: day(date) } as never });
    await pay('2026-02-10', 5000);
    await pay('2026-04-10', 500);
    const { id: _id, createdAt: _at, ...saved } = await save(caseId);
    const [row] = (saved.result as any).paraBirimleri;
    expect(row).toMatchObject({ sonrakiTahsilat: 500, kayitliFaizHaric: 0, kayitliFaizDahil: 250, takipOncesiFaiz: 250 });
    expect(row.borcuAsanTahsilat).toBeCloseTo(5000 - row.borcaSayilanTahsilat, 2);
    expect(row.borcuAsanTahsilat).toBeGreaterThan(0);
    expect(row.uyarilar.join(' ')).toContain('bu kaleme faiz işletilmedi');

    const result = JSON.parse(JSON.stringify(saved.result));
    for (const field of ['borcuAsanTahsilat', 'sonrakiTahsilat', 'kayitliFaizDahil', 'kayitliFaizHaric']) delete result.paraBirimleri[0][field];
    const older = await prisma.interestCalculationRecord.create({ data: { ...saved, result } as never });
    expect((await get(`/interest-engine/records/${older.id}/diff`)).body).toMatchObject({ sonucDegisti: false, tutarFarklari: [] });
    await pay('2026-05-10', 40);
    const report = (await get(`/interest-engine/records?caseId=${caseId}`)).body;
    const newest = report.find((entry: any) => entry.id !== older.id);
    expect((await get(`/interest-engine/records/${newest.id}/diff`)).body.tutarFarklari).toEqual([{ paraBirimi: 'TRY', alan: 'sonrakiTahsilat', eski: 500, yeni: 540, fark: 40 }]);
  });

  it('motorun okuduğu oran çizelgesi, iptal edilmiş takip öncesi faiz ve kesinleşme günü girdide durur', async () => {
    const { caseId, itemId } = await openCase();
    const schedule = [{ kind: 'AKDI', currency: 'TRY', validFrom: '2026-01-01', validTo: null, annualRatePercent: 73, sourceReference: 'Sentetik sözleşme m.4' }];
    await prisma.claimItem.update({ where: { id: itemId }, data: { interestRateSchedule: schedule } });
    const cancelled = await prisma.claimItem.create({
      data: { tenantId, caseId, itemType: 'PRE_INTEREST', status: 'CANCELLED', amount: 5, originalAmount: 5, demandedAmount: 5, currency: 'TRY', description: 'Sentetik' } as never,
    });
    const saved = await save(caseId);
    const input = saved.input as any;
    expect(input.alacaklar.find((row: any) => row.id === itemId).interestRateSchedule).toEqual(schedule);
    expect(input.alacaklar.map((row: any) => row.id)).toContain(cancelled.id);
    expect(input).toMatchObject({ kesinlesmeler: [], bekletilenTahsilatlar: [], dosya: { type: 'GENERAL_EXECUTION' } });
    // İptal edilmiş kayıt o dönemi motora geri vermez: yalnız takip sonrası 28 + 1 gün, akdi oranla
    expect((saved.result as any).paraBirimleri[0].donemler).toEqual([expect.objectContaining({ baslangic: '2026-02-01', oranYuzde: 73 })]);
  });

  it('hesabı etkileyen çek kaydı girdide durur; değişince fark "çek / senet kayıtları" altında görünür', async () => {
    const { caseId, itemId } = await openCase();
    const instrument = await prisma.caseInstrument.create({
      data: { tenantId, caseId, instrumentType: 'CEK', serialNo: `S-${randomUUID().slice(0, 8)}`, amount: 1000, currency: 'TRY', issueDate: day('2025-12-01'), presentmentDate: day('2026-01-01'), presentmentDateSource: 'Sentetik banka şerhi' } as never,
    });
    await prisma.claimItem.update({ where: { id: itemId }, data: { instrumentId: instrument.id } });
    const saved = await save(caseId);
    expect(saved.status).toBe('HESAPLANDI');
    await prisma.caseInstrument.update({ where: { id: instrument.id }, data: { presentmentDate: day('2026-01-05') } });
    expect((await get(`/interest-engine/records/${saved.id}/diff`)).body).toMatchObject({ yeniDurum: 'HESAPLANMADI', degisenGirdiler: ['cekSenetKayitlari'] });
  });

  it('politika bekletmesi girdide durur (MT-4)', async () => {
    const { caseId, itemId } = await openCase();
    const saved = await save(caseId);
    expect(saved.input).toMatchObject({ politikaBekletmeleri: [] });
    const holds = jest.spyOn(holdReader, 'readPolicyHoldClaimItemIds').mockResolvedValue(new Set([itemId]));
    try {
      expect((await get(`/interest-engine/records/${saved.id}/diff`)).body.degisenGirdiler).toEqual(['politikaBekletmeleri']);
    } finally {
      holds.mockRestore();
    }
  });

  it('serbest metin değiştirilemeyen kayda yazılmaz (G-1)', async () => {
    const { caseId, itemId } = await openCase();
    await prisma.claimItem.update({
      where: { id: itemId },
      data: { referenceNo: 'SERBEST-REF', metadata: { not: 'SERBEST-META', ilam: { mahkeme: 'SERBEST-MAHKEME', kesinlesmeTarihi: '2025-12-01' } } },
    });
    await prisma.claimItem.create({
      data: {
        tenantId, caseId, itemType: 'EXPENSE', description: 'SERBEST-ACIKLAMA komisyon', amount: 5, originalAmount: 5, demandedAmount: 5, currency: 'TRY', interestAccrualStatus: 'NO_INTEREST',
        noInterestReason: 'SERBEST-GEREKCE', noInterestConfirmedById: userId, noInterestConfirmedAt: day('2026-01-01'),
      } as never,
    });
    const { input } = await save(caseId);
    expect(JSON.stringify(input)).not.toContain('SERBEST');
    const rows = (input as any).alacaklar;
    expect(rows.find((row: any) => row.id === itemId)).toMatchObject({ metadata: { ilam: { kesinlesmeTarihi: '2025-12-01' } } });
    expect(rows.find((row: any) => row.itemType === 'EXPENSE')).toMatchObject({ faizsizlikGerekcesiYazili: true, kambiyoKomisyonu: true });
  });

  it('hesap yapılamıyorsa kayıt gerekçeyi saklar, sıfır yazmaz; belge transaction geri alınırsa kayıt da kalmaz', async () => {
    const { caseId } = await openCase(null);
    const saved = await save(caseId);
    expect(saved.status).toBe('HESAPLANMADI');
    expect((saved.result as any).paraBirimleri[0]).toMatchObject({ toplamFaiz: null, toplamBorc: null });

    await expect(prisma.$transaction(async (tx) => {
      await service.record({ tenantId, caseId, hesapGunu: '2026-03-02', amac: 'TAKIP_TALEBI' }, tx);
      throw new Error('belge üretilemedi');
    })).rejects.toThrow('belge üretilemedi');
    expect(await prisma.interestCalculationRecord.count({ where: { caseId } })).toBe(1);
  });
});

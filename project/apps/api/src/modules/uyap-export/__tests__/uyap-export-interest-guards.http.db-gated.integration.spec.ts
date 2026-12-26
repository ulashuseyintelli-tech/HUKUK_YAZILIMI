jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { CanActivate, ExecutionContext, INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AuthGuard } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { StorageModule } from '../../../common/storage/storage.module';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { CaseModule } from '../../case/case.module';
import { ErrorLogModule } from '../../error-log/error-log.module';
import { MetricsRegistryModule } from '../../metrics-registry/metrics-registry.module';
import { UyapModule } from '../../uyap/uyap.module';
import { UyapExportModule } from '../uyap-export.module';

/**
 * UYAP'a verilecek dosyada faiz denetimleri — GERÇEK HTTP + disposable PostgreSQL. Talimat tercihi (26.12.2026), kesin
 * onay ayrıca alınacak. Bütün değerler sentetiktir; UYAP'a hiçbir şey gönderilmez.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error('UYAP-EXPORT-INTEREST DB gate blocked: CI requires an approved TEST_DATABASE_URL.');
const describeWithDisposableDb = TEST_DB_URL ? describe : describe.skip;

describeWithDisposableDb('UYAP çıktısında faiz denetimleri (HTTP + disposable PostgreSQL)', () => {
  jest.setTimeout(300_000);
  let prisma: PrismaClient;
  let app: INestApplication;
  let tenantId: string;
  let adminId: string;
  let clientId: string;
  let debtorId: string;
  let sequence = 0;
  const suffix = randomUUID().slice(0, 8);

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await prisma.$connect();
    tenantId = `test-ci-uyapfaiz-${suffix}`;
    await prisma.tenant.create({ data: { id: tenantId, name: 'CI UYAPFAIZ', slug: tenantId } });
    adminId = (
      await prisma.user.create({ data: { tenantId, email: `uyapfaiz-${suffix}@example.test`, name: 'Sentetik', surname: 'Yönetici', role: 'ADMIN' } })
    ).id;
    clientId = (
      await prisma.client.create({ data: { tenantId, type: 'COMPANY', companyName: 'Sentetik Alacaklı A.Ş.', displayName: 'Sentetik Alacaklı A.Ş.' } as never })
    ).id;
    debtorId = (await prisma.debtor.create({ data: { tenantId, type: 'COMPANY', name: 'Sentetik Borçlu Ltd.' } as never })).id;
    const identity: CanActivate = {
      canActivate: async (context: ExecutionContext) => {
        const req = context.switchToHttp().getRequest();
        req.user = await prisma.user.findUniqueOrThrow({ where: { id: adminId }, include: { tenant: true } });
        return true;
      },
    };
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        StorageModule, ErrorLogModule, MetricsRegistryModule, CaseModule, UyapModule, UyapExportModule,
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue(identity)
      .overrideGuard(AuthGuard('jwt'))
      .useValue(identity)
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
    await prisma.auditLog.deleteMany({ where: { tenantId } }).catch(() => undefined);
    await prisma.tenant.deleteMany({ where: { id: tenantId } }).catch(() => undefined);
    await prisma.$disconnect();
  });

  const get = (path: string) => request(app.getHttpServer()).get(path);
  const post = (path: string, body: object) => request(app.getHttpServer()).post(path).send(body);

  const TAKIP_TARIHI = new Date('2026-02-01');
  type Kalem = { type?: string; amount?: number; currency?: string; interestType?: string | null; interestRate?: number | null; interestStartDate?: Date | null };

  /** `dues`: UYAP dışa aktarımının okuduğu satırlar; `items`: takip talebinin ve UYAP XML'in okuduğu kalemler. */
  async function seedCase(data: Record<string, unknown>, dues: Kalem[], items: Kalem[] = [{}]): Promise<string> {
    const { id: caseId } = await prisma.case.create({
      data: {
        tenantId, fileNumber: `UYF-${suffix}-${++sequence}`, type: 'GENERAL_EXECUTION', proceedingType: 'GENERAL_EXECUTION', currency: 'TRY',
        clientId, startDate: TAKIP_TARIHI, caseDate: TAKIP_TARIHI, interestType: 'YASAL', ...data,
      } as never,
    });
    await prisma.caseClient.create({ data: { caseId, clientId } });
    await prisma.caseDebtor.create({ data: { caseId, debtorId } });
    for (const due of dues) {
      await prisma.due.create({
        data: { caseId, type: 'PRINCIPAL', amount: 1000, currency: 'TRY', description: 'Sentetik alacak', dueDate: TAKIP_TARIHI, interestType: 'YASAL', interestStartDate: TAKIP_TARIHI, ...due } as never,
      });
    }
    for (const { type, amount = 1000, currency = 'TRY', ...interest } of items) {
      const faiz = { interestType: 'YASAL', interestRate: null, interestStartDate: TAKIP_TARIHI, ...interest };
      await prisma.claimItem.create({
        data: {
          tenantId, caseId, itemType: type ?? 'PRINCIPAL', originalAmount: amount, demandedAmount: amount, amount, currency,
          description: 'Sentetik alacak', status: 'ACTIVE', interestAccrualStatus: faiz.interestType ? 'ACCRUES' : 'NO_INTEREST',
          ...(faiz.interestType ? faiz : {}),
        } as never,
      });
    }
    return caseId;
  }

  const paths = (caseId: string) => ({ indir: `/uyap-export/download/${caseId}`, xml: `/uyap/xml/case/${caseId}`, xmlIndir: `/uyap/xml/case/${caseId}/download` });

  /** Dışa aktarımın bütün uçları durur ve neden söylenir. */
  async function expectExportStopped(caseId: string, fragments: string[]) {
    const has = (value: unknown) => fragments.filter((f) => !JSON.stringify(value ?? '').includes(f));
    const indir = await get(paths(caseId).indir);
    expect({ durum: indir.status, eksik: has(indir.body.message) }).toEqual({ durum: 400, eksik: [] });
    const tekil = await post('/uyap-export/single', { caseId });
    expect({ success: tekil.body.success, xml: tekil.body.xml, eksik: has(tekil.body.errors) }).toEqual({ success: false, xml: undefined, eksik: [] });
    const dogrula = await get(`/uyap-export/validate/${caseId}`);
    expect({ isValid: dogrula.body.isValid, eksik: has(dogrula.body.errors) }).toEqual({ isValid: false, eksik: [] });
    const saglam = await seedCase({}, [{}]);
    const toplu = await post('/uyap-export/batch', { caseIds: [saglam, caseId] });
    expect({ success: toplu.body.success, xml: toplu.body.xml }).toEqual({ success: false, xml: undefined });
    expect((await post('/uyap-export/batch/download', { caseIds: [saglam, caseId] })).status).toBe(400);
    expect(await prisma.auditLog.count({ where: { tenantId, entityId: caseId } })).toBe(0);
  }

  async function expectExported(caseId: string) {
    const res = await get(paths(caseId).indir).responseType('blob');
    const content = (res.body as Buffer).toString('utf8');
    expect({ status: res.status, content: res.status === 200 ? '' : content }).toEqual({ status: 200, content: '' });
    return content;
  }

  describe('temerrüt faizi (kod doğrulanana kadar)', () => {
    it('faizi yasal olan dosya dışa aktarılır', async () => {
      const caseId = await seedCase({}, [{}]);
      expect(await expectExported(caseId)).toContain('2026-02-01 tarihinden itibaren Adi Kanuni Faiz');
      expect((await get(paths(caseId).xml)).status).toBe(200);
    });

    it('temerrüt faizli kalem: dışa aktarımın hiçbir ucu çıktı vermez, yasal faiz yazılmaz', async () => {
      const caseId = await seedCase({ interestType: 'TEMERRUT' }, [{ interestType: 'TEMERRUT' }], [{ interestType: 'TEMERRUT' }]);
      await expectExportStopped(caseId, ['Temerrüt faizi']);
      expect((await get(paths(caseId).xml)).status).toBe(400);
      expect((await get(paths(caseId).xmlIndir)).status).toBe(400);
    });

    it('başlangıç günü olmayan ya da yan kalemdeki temerrüt faizi de durdurur', async () => {
      await expectExportStopped(await seedCase({}, [{ interestType: 'TEMERRUT', interestStartDate: null }]), ['Temerrüt faizi']);
      await expectExportStopped(await seedCase({}, [{}, { type: 'EXPENSE', amount: 50, interestType: 'TEMERRUT' }]), ['Temerrüt faizi']);
    });
  });
});

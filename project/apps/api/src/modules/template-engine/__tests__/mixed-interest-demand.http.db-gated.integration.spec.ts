jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { KAPI_ILETISI } from '../../uyap/__tests__/uyap-ic-veri';
import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AuthGuard } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import * as AdmZip from 'adm-zip';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { StorageModule } from '../../../common/storage/storage.module';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { CaseModule } from '../../case/case.module';
import { DocumentModule } from '../../document/document.module';
import { ErrorLogModule } from '../../error-log/error-log.module';
import { MetricsRegistryModule } from '../../metrics-registry/metrics-registry.module';
import { PdfModule } from '../../pdf/pdf.module';
import { UyapExportModule } from '../../uyap-export/uyap-export.module';
import { UyapModule } from '../../uyap/uyap.module';
import { TemplateEngineModule } from '../template-engine.module';
import { extractPdfText } from './pdf-text-extract';
import { SABIT_METINLER, metinOnayla } from '../../../../test/belge-metni-onayi';
import { sentetikOranSatirlari, sentetikOranSil } from '../../../../test/sentetik-oran-satirlari';

/** Doğrulanmış oran VAR kabul edilir; böylece yalnız karma dosya kuralı ölçülür. */
/**
 * Soru 53-A (owner kararı 27.12.2026) — faizli ve faizsiz kalem ayrı hesaplanır ve ayrı cümleye yazılır; cümlenin metni onaylanana
 * kadar karma dosyanın takip talebi ve UYAP çıktısı üretilmez. GERÇEK HTTP + disposable PostgreSQL. Bütün değerler sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) {
  throw new Error('MIXED-INTEREST-DEMAND DB gate blocked: CI requires an approved TEST_DATABASE_URL.');
}
const describeWithDisposableDb = TEST_DB_URL ? describe : describe.skip;
const PRODUCTION_VALIDATION_OPTIONS = { whitelist: true, forbidNonWhitelisted: true, transform: true } as const;

class DbUserIdentityGuard implements CanActivate {
  constructor(private readonly db: () => PrismaClient) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const user = await this.db().user.findUnique({ where: { id: String(req.headers['x-test-user-id']) }, include: { tenant: true } });
    if (!user || !user.isActive) throw new UnauthorizedException();
    req.user = user;
    return true;
  }
}


type Path = [name: string, method: 'GET' | 'POST', path: string];
const BEKLIYOR = 'KARMA_FAIZ_METNI_ONAY_BEKLIYOR';

describeWithDisposableDb('Karma dosyada faizli ve faizsiz kalem (HTTP + disposable PostgreSQL)', () => {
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
    const identity = new DbUserIdentityGuard(() => prisma);
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        StorageModule,
        ErrorLogModule,
        MetricsRegistryModule,
        CaseModule,
        TemplateEngineModule,
        PdfModule,
        UyapExportModule,
        UyapModule,
        DocumentModule,
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue(identity)
      .overrideGuard(AuthGuard('jwt'))
      .useValue(identity)
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe(PRODUCTION_VALIDATION_OPTIONS));
    await app.init();

    tenantId = `test-ci-karma-${suffix}`;
    await prisma.tenant.create({ data: { id: tenantId, name: 'CI KARMA', slug: tenantId } });
    await sentetikOranSatirlari(prisma, tenantId, { LEGAL_3095: 31.5 }); // belge, takip gününün doğrulanmış oranı olmadan üretilmez (soru 6-A)
    adminId = (
      await prisma.user.create({ data: { tenantId, email: `karma-${suffix}@example.test`, name: 'Sentetik', surname: 'Yönetici', role: 'ADMIN' } })
    ).id;
    await metinOnayla(prisma, tenantId, adminId, ...SABIT_METINLER); // resmî ihtar ve işlemiş faiz metni onaylı büro; onaysız hâli belge-metni-onayi testinde
    clientId = (
      await prisma.client.create({ data: { tenantId, type: 'COMPANY', companyName: 'Sentetik Alacaklı A.Ş.', displayName: 'Sentetik Alacaklı A.Ş.', vkn: '1234567890' } as never })
    ).id;
    debtorId = (await prisma.debtor.create({ data: { tenantId, type: 'COMPANY', name: 'Sentetik Borçlu Ltd.' } as never })).id;
    await prisma.debtorAddress.create({ data: { debtorId, street: 'Sentetik Sokak No:1', city: 'İstanbul', fullText: 'Sentetik Sokak No:1 İstanbul' } });
  });

  afterAll(async () => {
    await app?.close();
    await prisma.auditLog.deleteMany({ where: { tenantId } }).catch(() => undefined);
    await sentetikOranSil(prisma, [tenantId]);
    await prisma.tenant.deleteMany({ where: { id: tenantId } }).catch(() => undefined);
    await prisma.$disconnect();
  });

  const get = (path: string) => request(app.getHttpServer()).get(path).set('x-test-user-id', adminId);
  const post = (path: string, body: object = {}) => request(app.getHttpServer()).post(path).set('x-test-user-id', adminId).send(body);
  const call = ([, method, path]: Path) => (method === 'GET' ? get(path) : post(path)).responseType('blob');
  const json = (res: { body: unknown }): Record<string, any> =>
    Buffer.isBuffer(res.body) ? JSON.parse((res.body as Buffer).toString('utf8')) : (res.body as Record<string, any>);

  const FAIZLI = { interestAccrualStatus: 'ACCRUES', interestType: 'YASAL', interestStartDate: new Date('2026-02-01') };
  const FAIZSIZ = { interestAccrualStatus: 'NO_INTEREST', noInterestReason: 'Sentetik gerekçe', noInterestConfirmedById: 'sentetik-onay', noInterestConfirmedAt: new Date('2026-02-01') };

  async function seedCase(items: Array<Record<string, unknown> & { amount: number }>, data: Record<string, unknown> = {}): Promise<string> {
    const { id: caseId } = await prisma.case.create({
      data: {
        tenantId, fileNumber: `KRM-${suffix}-${++sequence}`, type: 'GENERAL_EXECUTION', proceedingType: 'GENERAL_EXECUTION', currency: 'TRY', clientId,
        startDate: new Date('2026-02-01'), caseDate: new Date('2026-02-01'), interestType: 'YASAL', ...data,
      } as never,
    });
    await prisma.caseClient.create({ data: { caseId, clientId } });
    await prisma.caseDebtor.create({ data: { caseId, debtorId } });
    for (const { amount, ...item } of items) {
      const type = (item.itemType as string) ?? 'PRINCIPAL';
      const faizli = item.interestAccrualStatus === 'ACCRUES';
      await prisma.due.create({
        data: {
          caseId, type: type === 'CONTRACTUAL_PENALTY' ? 'CEZAI_SART' : type, amount, currency: 'TRY', description: 'Sentetik', dueDate: new Date('2026-02-01'), accruesInterest: faizli,
          interestType: faizli ? 'YASAL' : null, interestRate: faizli ? 31.5 : null, interestStartDate: faizli ? new Date('2026-02-01') : null,
        } as never,
      });
      await prisma.claimItem.create({
        data: { tenantId, caseId, itemType: type, originalAmount: amount, demandedAmount: amount, amount, currency: 'TRY', description: 'Sentetik', dueDate: new Date('2026-02-01'), status: 'ACTIVE', ...item } as never,
      });
    }
    return caseId;
  }

  const textPaths = (caseId: string): Path[] => [
    ['metin', 'GET', `/template-engine/takip-talebi/case/${caseId}`],
    ['PDF', 'GET', `/template-engine/case/${caseId}/pdf?type=takip-talebi`],
    ['Word', 'GET', `/template-engine/case/${caseId}/word?type=takip-talebi`],
    ['merkezi DOCX', 'POST', `/template-engine/cases/${caseId}/documents/docx?type=takip-talebi`],
    ['merkezi PDF', 'POST', `/template-engine/cases/${caseId}/documents/pdf?type=takip-talebi`],
    ['eski PDF ucu', 'GET', `/pdf/takip-talebi/${caseId}`],
  ];
  const dataPaths = (caseId: string): Path[] =>
    (['takip-talebi', 'odeme-emri'] as const).flatMap((kind): Path[] => [
      [`XML ${kind}`, 'GET', `/template-engine/case/${caseId}/xml?type=${kind}`],
      [`UDF ${kind}`, 'GET', `/template-engine/case/${caseId}/udf?type=${kind}`],
      [`UDF indir ${kind}`, 'GET', `/template-engine/case/${caseId}/udf/download?type=${kind}`],
      [`merkezi XML ${kind}`, 'POST', `/template-engine/cases/${caseId}/documents/xml?type=${kind}`],
    ]);
  async function outcomes(paths: Path[]) {
    const out: Record<string, unknown> = {};
    for (const path of paths) {
      const res = await call(path);
      out[path[0]] = res.status === 400 ? json(res).code : res.status < 300 ? 'ÜRETİLDİ' : res.status;
    }
    return out;
  }
  const all = (paths: Path[], value: unknown) => Object.fromEntries(paths.map(([name]) => [name, value]));
  async function contentOf(path: Path): Promise<string> {
    const res = await call(path);
    expect({ yol: path[0], durum: res.status < 300 }).toEqual({ yol: path[0], durum: true });
    const body = Buffer.isBuffer(res.body) ? res.body : Buffer.from(JSON.stringify(res.body));
    if (body.subarray(0, 4).toString() === '%PDF') return extractPdfText(body).text;
    if (body.subarray(0, 2).toString() === 'PK') return new AdmZip(body).getEntry('word/document.xml')!.getData().toString('utf8');
    return body.toString('utf8');
  }
  /** PDF metin çıkarımı boşlukları atar: iki taraf da boşluksuz karşılaştırılır. */
  const flat = (text: string) => {
    // Etiket kalmayana kadar temizlenir: tek geçiş, parçaları birleşince yeni bir etiket bırakabilir
    let current = text;
    for (let previous = ''; previous !== current; ) {
      previous = current;
      current = current.replace(/<[^>]+>/g, '');
    }
    return current.replace(/\s+/g, '');
  };

  const KARMA = [{ amount: 100000, ...FAIZLI }, { amount: 50000, ...FAIZSIZ }];
  const MASRAFLI = [{ amount: 100000, ...FAIZLI }, { amount: 777.43, itemType: 'EXPENSE', ...FAIZSIZ }];

  it.each([
    ['iki asıl alacaktan yalnız biri faizli', KARMA],
    ['asıl alacak faizli, masraf faizsiz', MASRAFLI],
    ['asıl alacak faizsiz, cezai şart faizli', [{ amount: 50000, ...FAIZSIZ }, { amount: 100000, itemType: 'CONTRACTUAL_PENALTY', ...FAIZLI }]],
  ])('metin onaylanmadıkça bütün yollar ve ödeme emri durur: %s', async (_ad, items) => {
    const caseId = await seedCase(items);
    const paths = [...textPaths(caseId), ...dataPaths(caseId)];
    expect(await outcomes(paths)).toEqual(all(paths, BEKLIYOR));
    expect(json(await call(paths[0])).message).toContain('faiz istenen ve istenmeyen alacak kalemleri birlikte var');
    expect(await prisma.documentArtifact.count({ where: { tenantId, caseId } })).toBe(0);
    // Ödeme emri aynı isteği yazar (İİK m.60/2-1): ayrılamayan cümleyle o da çıkmaz
    for (const path of [`/template-engine/odeme-emri/case/${caseId}`, `/documents/case/${caseId}/payment-order`]) expect((await get(path)).body).toMatchObject({ code: BEKLIYOR });
  });

  it('takip talebi beklerken UYAP çıktıları da bekler', async () => {
    const caseId = await seedCase(MASRAFLI);
    for (const path of [`/uyap-export/download/${caseId}`, `/uyap/xml/case/${caseId}`, `/uyap/xml/case/${caseId}/download`]) {
      const res = await get(path);
      expect({ path, durum: res.status, faiz: /faiz/i.test(JSON.stringify(res.body)) }).toEqual({ path, durum: 400, faiz: true });
    }
    expect((await get(`/uyap-export/validate/${caseId}`)).body.errors).toEqual([expect.stringContaining('faiz istenen ve istenmeyen alacak kalemleri birlikte var'), KAPI_ILETISI]);
  });

  it('bütün kalemler faizliyse ya da yanında yalnız işlemiş faiz varsa cümle değişmez ve belge çıkar', async () => {
    for (const items of [[{ amount: 100000, ...FAIZLI }], [{ amount: 100000, ...FAIZLI }, { amount: 777.43, itemType: 'INTEREST', ...FAIZSIZ }]]) {
      const caseId = await seedCase(items);
      expect(await outcomes(textPaths(caseId))).toEqual(all(textPaths(caseId), 'ÜRETİLDİ'));
      expect(flat(await contentOf(textPaths(caseId)[0]))).toContain(flat('takip tarihinden itibaren asıl alacağa işleyecek (YILLIK %31,50 (YASAL) değişen oranlarda) faizi ile tahsili talebidir.'));
    }
  });

  describe('metin onaylandığında', () => {
    beforeAll(() => metinOnayla(prisma, tenantId, adminId, 'FAIZ_KARMA'));

    it('metin, PDF ve Word iki kısmı ayrı tutarla yazar; XML ve UDF kapalı kalır', async () => {
      const caseId = await seedCase(KARMA);
      expect(await outcomes(textPaths(caseId))).toEqual(all(textPaths(caseId), 'ÜRETİLDİ'));
      // Eski PDF ucu metin yolunun içeriğini tarayıcıyla basar; harfleri çıkarılamadığından yalnız üretildiği ölçülür
      for (const path of textPaths(caseId).filter(([ad]) => ad !== 'eski PDF ucu')) {
        const text = flat(await contentOf(path));
        for (const parca of [
          '150.000,00 TL tutarındaki alacağın icra gideri ve vek.ücr. ile tahsili; yalnız 100.000,00 TL tutarındaki kısmına (Asıl Alacak)',
          'takip tarihinden itibaren (100.000,00 TL için YILLIK %31,50 (YASAL) değişen oranlarda) faiz işletilmesi talebidir.',
          'Kalan 50.000,00 TL (Asıl Alacak) için faiz istenmemektedir.',
          'TBK. 100.mad.',
        ]) expect({ yol: path[0], parca, var: text.includes(flat(parca)) }).toEqual({ yol: path[0], parca, var: true });
        expect(text).not.toContain(flat('faizi ile tahsili'));
      }
      // Metin onaylı: neden artık onay değil, UYAP biçiminin bu ayrımı taşıyamamasıdır (D08-04)
      expect(await outcomes(dataPaths(caseId))).toEqual(all(dataPaths(caseId), 'KARMA_FAIZ_UYAP_BICIMI'));
    });

    it('senet dosyasında başlangıç "vade tarihi" kalır', async () => {
      const caseId = await seedCase(KARMA.map((item) => ({ ...item, dueDate: new Date('2026-02-01') })), { type: 'BOND', proceedingType: 'CAMBIO', metadata: { interestTypeSource: 'REQUEST_EXPLICIT' } }); // seçilen kanuni faizdir; belge türden "ticari" çıkarmaz
      expect(flat(await contentOf(textPaths(caseId)[0]))).toContain(flat('(Asıl Alacak) vade tarihinden itibaren (100.000,00 TL için YILLIK %31,50 (YASAL) değişen oranlarda) faiz işletilmesi talebidir. Kalan 50.000,00 TL (Asıl Alacak) için faiz istenmemektedir.'));
    });
  });
});

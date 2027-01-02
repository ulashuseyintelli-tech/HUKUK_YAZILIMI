jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { KAPI, KAPI_ILETISI } from '../../uyap/__tests__/uyap-ic-veri';
import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AuthGuard } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import * as AdmZip from 'adm-zip';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { SABIT_METINLER, metinOnayla } from '../../../../test/belge-metni-onayi';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { StorageModule } from '../../../common/storage/storage.module';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { CaseJudgmentModule } from '../../case-judgment/case-judgment.module';
import { CaseModule } from '../../case/case.module';
import { DocumentModule } from '../../document/document.module';
import { ErrorLogModule } from '../../error-log/error-log.module';
import { MetricsRegistryModule } from '../../metrics-registry/metrics-registry.module';
import { PdfModule } from '../../pdf/pdf.module';
import { UyapExportModule } from '../../uyap-export/uyap-export.module';
import { UyapModule } from '../../uyap/uyap.module';
import { TemplateEngineModule } from '../template-engine.module';
import { extractPdfText } from './pdf-text-extract';
import { executionOrderNoticeText } from '../official-notice-texts';
import { sentetikOranSatirlari, sentetikOranSil } from '../../../../test/sentetik-oran-satirlari';

/**
 * YR-1 / YR-1b / S18-e — zorunlu bilgisi eksik ya da çelişkili belge ÜRETİLMEZ. GERÇEK HTTP + disposable PostgreSQL.
 * Talimat tercihi (26.12.2026), kesin onay ayrıca alınacak. Bütün değerler sentetiktir.
 *
 * Ölçülen kusur: ekrandan açılan ilamlı dosyada ilam bilgisi alacak kalemine yazılıyor, belge ise yalnız CaseJudgment
 * tablosunu (üstelik var olmayan alan adlarıyla) okuyordu → mahkeme / esas / karar satırı boş belge ve ham koşul metni.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) {
  throw new Error('CASE-DOCUMENT-REQUIREMENTS DB gate blocked: CI requires an approved TEST_DATABASE_URL.');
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

const KINDS = ['takip-talebi', 'odeme-emri', 'icra-emri'] as const;
type Kind = (typeof KINDS)[number];
type Path = [name: string, method: 'GET' | 'POST', path: string];

const ILAM = { mahkemeAdi: 'Sentetik 3. Asliye Hukuk Mahkemesi', esasNo: '2025/101', kararNo: '2026/202' };
const ILAM_TARIHI = '2026-01-20';

describeWithDisposableDb('Belge için zorunlu bilgi denetimi (HTTP + disposable PostgreSQL)', () => {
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
        CaseJudgmentModule,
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

    tenantId = `test-ci-belge-${suffix}`;
    await prisma.tenant.create({ data: { id: tenantId, name: 'CI BELGE', slug: tenantId } });
    await sentetikOranSatirlari(prisma, tenantId); // belge, takip gününün doğrulanmış oranı olmadan üretilmez (soru 6-A)
    adminId = (
      await prisma.user.create({ data: { tenantId, email: `belge-${suffix}@example.test`, name: 'Sentetik', surname: 'Yönetici', role: 'ADMIN' } })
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
  const raw = (res: { body: unknown }): string => (Buffer.isBuffer(res.body) ? (res.body as Buffer).toString('utf8') : JSON.stringify(res.body));

  type ItemSeed = { ilam?: Record<string, unknown> | null; issueDate?: string | null; status?: string; extra?: Record<string, unknown> };
  async function seedCase(
    data: Record<string, unknown>,
    options: { items?: ItemSeed[]; judgments?: Array<Record<string, unknown>>; instruments?: Array<Record<string, unknown>>; lease?: boolean } = {},
  ): Promise<string> {
    const legalCase = await prisma.case.create({
      data: {
        tenantId, fileNumber: `BLG-${suffix}-${++sequence}`, type: 'GENERAL_EXECUTION', currency: 'TRY', clientId,
        startDate: new Date('2026-02-01'), caseDate: new Date('2026-02-01'), interestType: 'YASAL', ...data,
      } as never,
    });
    const caseId = legalCase.id;
    await prisma.caseClient.create({ data: { caseId, clientId } });
    await prisma.caseDebtor.create({ data: { caseId, debtorId } });
    for (const item of options.items ?? [{}]) {
      await prisma.claimItem.create({
        data: {
          tenantId, caseId, itemType: 'PRINCIPAL', originalAmount: 1000, demandedAmount: 1000, amount: 1000, currency: 'TRY',
          description: 'Sentetik asıl alacak', dueDate: new Date('2026-02-01'), status: item.status ?? 'ACTIVE', interestAccrualStatus: 'ACCRUES', interestType: 'YASAL', interestStartDate: new Date('2026-02-01'),
          ...(item.ilam ? { metadata: { ilam: item.ilam } } : {}),
          ...(item.issueDate ? { issueDate: new Date(item.issueDate) } : {}),
          ...(item.extra ?? {}),
        } as never,
      });
      // Ekrandan açılan dosya gibi: her kalemin alacak satırı da vardır (69-A: satırsız dosyadan UYAP çıktısı çıkmaz)
      if (item.status === 'CANCELLED') continue; // iptal kalemin satırı dışa aktarıma girmez
      const faizsiz = item.extra?.interestAccrualStatus === 'NO_INTEREST';
      await prisma.due.create({
        data: {
          caseId, type: (item.extra?.itemType as string) ?? 'PRINCIPAL', amount: 1000, currency: 'TRY', description: 'Sentetik alacak', dueDate: new Date('2026-02-01'),
          interestType: faizsiz ? null : 'YASAL', interestRate: faizsiz ? null : 24, interestStartDate: faizsiz ? null : new Date('2026-02-01'), accruesInterest: !faizsiz,
        } as never,
      });
    }
    for (const j of options.judgments ?? []) await prisma.caseJudgment.create({ data: { tenantId, caseId, ...j } as never });
    for (const i of options.instruments ?? []) await prisma.caseInstrument.create({ data: { tenantId, caseId, ...i } as never });
    if (options.lease) {
      await prisma.caseLease.create({
        data: { tenantId, caseId, startDate: new Date('2025-01-01'), monthlyRent: 7000, propertyAddress: 'Sentetik Sokak No:1' } as never,
      });
    }
    return caseId;
  }

  const TAM_ILAM: ItemSeed = { ilam: ILAM, issueDate: ILAM_TARIHI };
  const TAM_KARAR = { courtName: ILAM.mahkemeAdi, caseNo: ILAM.esasNo, decisionNo: ILAM.kararNo, decisionDate: new Date(ILAM_TARIHI), judgmentSummary: 'Sentetik hüküm özeti' };

  /** Dosya kaydından belge üreten uçlar: tür başına dokuz yol; takip talebinde ayrıca eski PDF ucu. */
  const casePaths = (caseId: string, kinds: readonly Kind[] = KINDS): Path[] => [
    ...kinds.flatMap((kind): Path[] => [
      [`metin ${kind}`, 'GET', `/template-engine/${kind}/case/${caseId}`],
      [`PDF ${kind}`, 'GET', `/template-engine/case/${caseId}/pdf?type=${kind}`],
      [`Word ${kind}`, 'GET', `/template-engine/case/${caseId}/word?type=${kind}`],
      [`XML ${kind}`, 'GET', `/template-engine/case/${caseId}/xml?type=${kind}`],
      [`UDF ${kind}`, 'GET', `/template-engine/case/${caseId}/udf?type=${kind}`],
      [`UDF indir ${kind}`, 'GET', `/template-engine/case/${caseId}/udf/download?type=${kind}`],
      [`merkezi DOCX ${kind}`, 'POST', `/template-engine/cases/${caseId}/documents/docx?type=${kind}`],
      [`merkezi PDF ${kind}`, 'POST', `/template-engine/cases/${caseId}/documents/pdf?type=${kind}`],
      [`merkezi XML ${kind}`, 'POST', `/template-engine/cases/${caseId}/documents/xml?type=${kind}`],
    ]),
    ...(kinds.includes('takip-talebi') ? [['eski PDF ucu', 'GET', `/pdf/takip-talebi/${caseId}`] as Path] : []),
  ];

  async function expectRejected(paths: Path[], code: string, fragments: string[]) {
    const results = [];
    for (const path of paths) {
      const res = await call(path);
      const body = res.status === 400 ? json(res) : {};
      results.push({ yol: path[0], durum: res.status, kod: body.code, alanlar: fragments.every((f) => String(body.message).includes(f)) });
    }
    expect(results).toEqual(paths.map(([yol]) => ({ yol, durum: 400, kod: code, alanlar: true })));
  }

  /**
   * Eski PDF ucu metni bir sayfayı aşan HER belgede (bu değişiklikten bağımsız, sayfa altlığı hatası) 500 verir; ilamlı
   * metin iki sayfadır. Bu yüzden o uçta yalnız "zorunlu bilgi nedeniyle reddedilmedi" sınanır.
   */
  async function expectProduced(paths: Path[]) {
    const results = [];
    for (const path of paths) {
      const res = await call(path);
      const { status } = res;
      if (/UYAP|UDF indir/.test(path[0])) { // UYAP dosyası ve `.udf` dosyası (D08-03) hiçbir dosyada verilmez; "üretilir" burada dosyanın kendi engeli olmadığı anlamına gelir
        results.push({ yol: path[0], uretildi: status === 400 && json(res).code === KAPI });
        continue;
      }
      results.push({ yol: path[0], uretildi: path[0] === 'eski PDF ucu' ? status !== 400 : status === (path[1] === 'POST' ? 201 : 200) });
    }
    expect(results).toEqual(paths.map(([yol]) => ({ yol, uretildi: true })));
  }

  /** İlamlı / nafaka dosyasında takip talebi ve icra emri üretilir; ödeme emri icra emrine yönlendirerek durur (İİK m. 32). */
  async function expectIlamliProduced(caseId: string) {
    await expectProduced(casePaths(caseId, ['takip-talebi', 'icra-emri']));
    await expectRejected(casePaths(caseId, ['odeme-emri']), 'ILAMLI_TAKIPTE_ICRA_EMRI', ['icra emri', 'm. 32']);
  }

  const docxText = (res: { body: unknown }) => new AdmZip(res.body as Buffer).getEntry('word/document.xml')!.getData().toString('utf8');

  /** Tam ilam bilgisi beş biçimin beşinde de basılır. */
  async function expectIlamPrinted(caseId: string) {
    const text = String((await get(`/template-engine/takip-talebi/case/${caseId}`)).body.content);
    expect(text).toContain(ILAM.mahkemeAdi);
    expect(text).toContain('2025/101 E., 2026/202 K.');
    expect(text).toContain('Karar Tarihi: 20.01.2026');
    expect(text).not.toMatch(/\{\{(#if )?court/);
    const icra = String((await get(`/template-engine/icra-emri/case/${caseId}`)).body.content);
    expect(icra).toContain(ILAM.mahkemeAdi);
    expect(icra).toContain('2025/101 E., 2026/202 K.');
    const outputs = {
      word: docxText(await call(['w', 'GET', `/template-engine/case/${caseId}/word?type=takip-talebi`])),
      pdf: extractPdfText((await call(['p', 'GET', `/template-engine/case/${caseId}/pdf?type=takip-talebi`])).body as Buffer).text,
      xml: raw(await call(['x', 'GET', `/template-engine/case/${caseId}/xml?type=takip-talebi`])),
      udf: raw(await call(['u', 'GET', `/template-engine/case/${caseId}/udf?type=takip-talebi`])),
    };
    for (const [name, content] of Object.entries(outputs)) {
      expect({ name, esas: content.includes('2025/101'), karar: content.includes('2026/202') }).toEqual({ name, esas: true, karar: true });
    }
  }

  describe('YR-1 ilam bilgisi — dosya kaydından belge', () => {
    const ILAMLI = { proceedingType: 'JUDGMENT_ENFORCEMENT' };

    it('ekrandan (POST /cases) ilam bilgisi tam girilen ilamlı dosya: bütün yollar üretir, bilgi beş biçimde basılır', async () => {
      const opened = await post('/cases', {
        fileNumber: `EKRAN-${suffix}`, type: 'GENERAL_EXECUTION', subType: 'ILAMLI', interestType: 'YASAL', startDate: '2026-02-01',
        creditors: [{ id: clientId, type: 'COMPANY', name: 'Sentetik Alacaklı A.Ş.' }], caseDebtors: [{ debtorId, role: 'ASIL_BORCLU' }],
        dues: [{
          type: 'PRINCIPAL', description: 'İlam asıl alacağı', amount: 1000, dueDate: '2026-01-20', interestStartDate: '2026-02-01', sourceDocumentType: 'ILAM',
          ilamMahkeme: ILAM.mahkemeAdi, ilamEsasNo: ILAM.esasNo, ilamKararNo: ILAM.kararNo, issueDate: ILAM_TARIHI,
        }],
      });
      expect({ status: opened.status, message: opened.body?.message }).toEqual({ status: 201, message: undefined });
      await expectIlamliProduced(opened.body.id);
      await expectIlamPrinted(opened.body.id);
    });

    it('CaseJudgment kaydı tam olan dosya: bütün yollar üretir; esas / karar no ve özet basılır', async () => {
      const caseId = await seedCase(ILAMLI, { judgments: [TAM_KARAR] });
      await expectIlamliProduced(caseId);
      await expectIlamPrinted(caseId);
      expect((await get(`/template-engine/takip-talebi/case/${caseId}`)).body.content).toContain('Özet: Sentetik hüküm özeti');
    });

    it('aynı ilamı taşıyan iki kalem ve CaseJudgment çelişki sayılmaz (yazım farkı dahil)', async () => {
      const caseId = await seedCase(ILAMLI, {
        judgments: [TAM_KARAR],
        items: [TAM_ILAM, { ilam: { ...ILAM, esasNo: ' 2025/101 E.', mahkemeAdi: 'SENTETİK 3. ASLİYE HUKUK MAHKEMESİ' }, issueDate: ILAM_TARIHI }],
      });
      await expectIlamliProduced(caseId);
    });

    it('ilam bilgisi hiç yok: dosya kaydından belge üreten her yol 400 ve eksik alan adları', async () => {
      const caseId = await seedCase(ILAMLI);
      const paths = casePaths(caseId);
      expect(paths).toHaveLength(28);
      await expectRejected(paths, 'ILAM_BILGISI_EKSIK', ['mahkeme adı', 'esas no', 'karar no', 'karar tarihi']);
      expect(await prisma.documentArtifact.count({ where: { tenantId, caseId } })).toBe(0);
      expect(await prisma.auditLog.count({ where: { tenantId, entityId: caseId } })).toBe(0);
    });

    it('tek alan eksikse yalnız o alan adı söylenir', async () => {
      const kararsiz = await seedCase(ILAMLI, { items: [{ ilam: { ...ILAM, kararNo: undefined }, issueDate: ILAM_TARIHI }] });
      expect(json(await call(casePaths(kararsiz)[0]))).toMatchObject({ code: 'ILAM_BILGISI_EKSIK', eksikAlanlar: ['karar no'] });
      const tarihsiz = await seedCase(ILAMLI, { items: [{ ilam: ILAM }] });
      expect(json(await call(casePaths(tarihsiz)[0]))).toMatchObject({ code: 'ILAM_BILGISI_EKSIK', eksikAlanlar: ['karar tarihi'] });
    });

    it('iki yarım kaynak birbirini tamamlamaz; iptal edilmiş kalemin ilamı kullanılmaz', async () => {
      const yarim = await seedCase(ILAMLI, {
        items: [{ ilam: { mahkemeAdi: ILAM.mahkemeAdi, esasNo: ILAM.esasNo } }, { ilam: { kararNo: ILAM.kararNo }, issueDate: ILAM_TARIHI }],
      });
      await expectRejected(casePaths(yarim, ['takip-talebi']), 'ILAM_BILGISI_EKSIK', ['karar no']);
      const iptal = await seedCase(ILAMLI, { items: [{}, { ...TAM_ILAM, status: 'CANCELLED' }] });
      await expectRejected(casePaths(iptal, ['takip-talebi']), 'ILAM_BILGISI_EKSIK', ['mahkeme adı']);
    });

    it.each([
      ['iki kalem', { items: [TAM_ILAM, { ilam: { ...ILAM, kararNo: '2026/999' }, issueDate: ILAM_TARIHI }] }, 'karar no'],
      ['kalem ile CaseJudgment', { items: [TAM_ILAM], judgments: [{ ...TAM_KARAR, decisionDate: new Date('2026-01-21') }] }, 'karar tarihi'],
    ])('çelişkili ilam (%s): her yol 400, çelişen alan söylenir, hiçbir kaynağa üstünlük verilmez', async (_ad, options, alan) => {
      const caseId = await seedCase(ILAMLI, options);
      await expectRejected(casePaths(caseId), 'ILAM_BILGISI_CELISKILI', [alan]);
    });

    it('nafaka dosyası da ilam bilgisi ister', async () => {
      await expectRejected(casePaths(await seedCase({ subCategory: 'NAFAKA' })), 'ILAM_BILGISI_EKSIK', ['mahkeme adı']);
      await expectIlamliProduced(await seedCase({ subCategory: 'NAFAKA' }, { items: [TAM_ILAM] }));
    });

    it('ilamsız dosya: takip talebi ve ödeme emri üretilir; icra emri ilam bilgisi ister', async () => {
      const caseId = await seedCase({ proceedingType: 'GENERAL_EXECUTION' });
      await expectProduced(casePaths(caseId, ['takip-talebi', 'odeme-emri']));
      await expectRejected(casePaths(caseId, ['icra-emri']), 'ILAM_BILGISI_EKSIK', ['mahkeme adı']);
      const ilamli = await seedCase({ proceedingType: 'GENERAL_EXECUTION' }, { items: [TAM_ILAM] });
      await expectProduced(casePaths(ilamli, ['icra-emri']));
    });
  });

  describe('Owner kararı 27.12.2026, soru 21 — belge türüne göre zorunlu alanlar', () => {
    const ILAMLI = { proceedingType: 'JUDGMENT_ENFORCEMENT' };
    const GUN = '2026-01-20';
    const TURLER: Array<[tur: string, tam: Record<string, unknown>, eksik: string[], basilan: string[], yok: string]> = [
      ['NOTER_SENEDI', { courtName: 'Sentetik 5. Noterliği', yevmiyeNo: '77743' }, ['noterlik', 'yevmiye no'], ['Sentetik 5. Noterliği', 'Yevmiye No: 77743', 'Senet Tarihi: 20.01.2026'], 'Noter senedi'],
      ['MAHKEME_SULH_KABUL', { courtName: 'Sentetik 4. Asliye Ticaret Mahkemesi', caseNo: '2025/404' }, ['mahkeme adı', 'esas no'], ['Sentetik 4. Asliye Ticaret Mahkemesi', 'Esas No: 2025/404', 'Tutanak Tarihi: 20.01.2026'], 'Mahkeme içi sulh / kabul tutanağı'],
      ['ICRA_KEFALETI', { courtName: 'Sentetik 9. İcra Dairesi', caseNo: '2025/909' }, ['icra dairesi', 'icra dosya no'], ['Sentetik 9. İcra Dairesi', 'Dosya No: 2025/909', 'Kefalet Tarihi: 20.01.2026'], 'İcra kefaleti'],
      ['AVUKAT_UZLASMASI', { taraflar: 'Sentetik Alacaklı A.Ş. ile Sentetik Borçlu Ltd.' }, ['taraflar'], ['Taraflar: Sentetik Alacaklı A.Ş. ile Sentetik Borçlu Ltd.', 'Uzlaşma Tarihi: 20.01.2026'], 'Avukat uzlaşma tutanağı'],
      ['ARABULUCULUK', { serh: 'Sentetik Sulh Hukuk Mahkemesi 2026/55 D.İş' }, ['şerh bilgisi'], ['Şerh: Sentetik Sulh Hukuk Mahkemesi 2026/55 D.İş', 'Anlaşma Tarihi: 20.01.2026'], 'Arabuluculuk anlaşması'],
    ];
    const kaydet = (caseId: string, belgeTuru: string, alanlar: Record<string, unknown>) => post('/case-judgments', { caseId, belgeTuru, decisionDate: GUN, ...alanlar });

    it.each(TURLER)('%s: bilgi tamsa bütün yollar üretir ve kendi alanlarını basar; esas / karar satırı boş basılmaz', async (tur, tam, _eksik, basilan, ad) => {
      const caseId = await seedCase(ILAMLI);
      expect((await kaydet(caseId, tur, tam)).status).toBe(201);
      await expectIlamliProduced(caseId);
      const outputs: Record<string, string> = {
        talep: String((await get(`/template-engine/takip-talebi/case/${caseId}`)).body.content),
        icra: String((await get(`/template-engine/icra-emri/case/${caseId}`)).body.content),
        word: docxText(await call(['w', 'GET', `/template-engine/case/${caseId}/word?type=takip-talebi`])),
        pdf: extractPdfText((await call(['p', 'GET', `/template-engine/case/${caseId}/pdf?type=takip-talebi`])).body as Buffer).text,
        xml: raw(await call(['x', 'GET', `/template-engine/case/${caseId}/xml?type=takip-talebi`])),
        udf: raw(await call(['u', 'GET', `/template-engine/case/${caseId}/udf?type=takip-talebi`])),
      };
      const flat = (text: string) => text.replace(/\s+/g, '');
      // PDF 'fl' harflerini tek glifle yazar, metin çıkarıcı onu çözemez: satır o noktadan bölünerek aranır
      const has = (content: string, line: string) => flat(line).split('fl').every((part) => flat(content).includes(part));
      for (const [cikti, content] of Object.entries(outputs)) {
        expect({ cikti, eksik: [ad, ...basilan].filter((line) => !has(content, line)) }).toEqual({ cikti, eksik: [] });
      }
      // İhtar paragrafı onaylı resmî metindir ("ilam alacağını"); belgenin geri kalanı ilam sözü taşımaz
      const ihtar = executionOrderNoticeText('PARA');
      expect(outputs.icra.split(ihtar)).toHaveLength(2);
      for (const text of [outputs.talep, outputs.icra.replace(ihtar, '')]) {
        expect(text).not.toMatch(/ E\., |Karar Tarihi|\{\{court|ilam alacağı|İlam sureti|DAYANAK İLAM|ilam alacağının/);
      }
    });

    it.each(TURLER)('%s: zorunlu alan eksikse her yol durur, eksik alan adı söylenir, belge kaydı oluşmaz', async (tur, _tam, eksik) => {
      const caseId = await seedCase(ILAMLI, { judgments: [{ courtName: '', decisionDate: new Date(GUN), metadata: { belge: { tur } } }] });
      await expectRejected(casePaths(caseId), 'ILAM_BILGISI_EKSIK', eksik);
      expect(json(await call(casePaths(caseId)[0])).eksikAlanlar).toEqual(eksik);
      expect(await prisma.documentArtifact.count({ where: { tenantId, caseId } })).toBe(0);
    });

    it('türler farklıysa çelişki sayılır; tanınmayan tür kapalıdır; nafaka belgesi yalnız mahkeme ilamıyla çıkar', async () => {
      const noter = { courtName: 'Sentetik 5. Noterliği', decisionDate: new Date(GUN), metadata: { belge: { tur: 'NOTER_SENEDI', yevmiyeNo: '77743' } } };
      const farkli = await seedCase(ILAMLI, { items: [TAM_ILAM], judgments: [noter] });
      await expectRejected(casePaths(farkli), 'ILAM_BILGISI_CELISKILI', ['belge türü']);
      const yevmiye = await seedCase(ILAMLI, { judgments: [noter, { ...noter, metadata: { belge: { tur: 'NOTER_SENEDI', yevmiyeNo: '77744' } } }] });
      await expectRejected(casePaths(yevmiye, ['takip-talebi']), 'ILAM_BILGISI_CELISKILI', ['yevmiye no']);
      const bilinmeyen = await seedCase(ILAMLI, { judgments: [{ ...TAM_KARAR, metadata: { belge: { tur: 'BASKA' } } }] });
      await expectRejected(casePaths(bilinmeyen, ['takip-talebi']), 'ILAM_BILGISI_EKSIK', ['belge türü']);
      const nafaka = await seedCase({ subCategory: 'NAFAKA' }, { judgments: [noter] });
      await expectRejected(casePaths(nafaka), 'NAFAKA_ILAM_GEREKLI', ['mahkeme ilamı']);
    });

    it('nafaka icra emri ilam bilgisini boş noktalı satırla değil kayıttaki değerle basar', async () => {
      const caseId = await seedCase({ subCategory: 'NAFAKA' }, { judgments: [TAM_KARAR] });
      const text = String((await get(`/template-engine/icra-emri/case/${caseId}`)).body.content);
      expect(text).toContain(`DAYANAK İLAM    : ${ILAM.mahkemeAdi}`);
      expect(text).toContain('2025/101 E., 2026/202 K.');
      expect(text).not.toContain('....../....... E.');
    });

    it('kayıt ucu: tür ve alanları saklar, günceller, bilinmeyen türü ve uzun değeri reddeder; öteki kayıt bilgisi silinmez', async () => {
      const caseId = await seedCase(ILAMLI);
      expect((await kaydet(caseId, 'BASKA', {})).status).toBe(400);
      expect((await kaydet(caseId, 'NOTER_SENEDI', { yevmiyeNo: 'x'.repeat(501) })).status).toBe(400);
      expect((await kaydet(caseId, 'NOTER_SENEDI', { yevmiyeNo: '1' })).status).toBe(400); // noterlik yok
      const { id } = (await kaydet(caseId, 'NOTER_SENEDI', { courtName: 'Sentetik 5. Noterliği', yevmiyeNo: '1' })).body;
      await prisma.caseJudgment.update({ where: { id }, data: { metadata: { belge: { tur: 'NOTER_SENEDI', yevmiyeNo: '1' }, baska: 'durur' } } });
      const put = (body: object) => request(app.getHttpServer()).put(`/case-judgments/${id}`).set('x-test-user-id', adminId).send(body);
      expect((await put({ yevmiyeNo: '2' })).status).toBe(200);
      expect((await put({ belgeTuru: 'BASKA' })).status).toBe(400);
      expect((await prisma.caseJudgment.findUnique({ where: { id } }))?.metadata).toEqual({ belge: { tur: 'NOTER_SENEDI', yevmiyeNo: '2' }, baska: 'durur' });
      expect((await put({ notes: 'yalnız not' })).status).toBe(200);
      expect((await prisma.caseJudgment.findUnique({ where: { id } }))?.metadata).toMatchObject({ belge: { yevmiyeNo: '2' } });
    });
  });

  describe('YR-1b kira bilgisi', () => {
    // Kira türü, sözleşme şekli ve yıllık kira bedelinin kayıt alanı yok; eskiden uydurma değer basılıyordu
    it.each([
      ['takip yolu kira', { proceedingType: 'RENT' }],
      ['alt kategori kira', { subCategory: 'KIRA' }],
    ])('%s: kira sözleşmesi kaydı olsa da takip talebi ve ödeme emri üretilmez, eksik alanlar söylenir', async (_ad, data) => {
      for (const lease of [true, false]) {
        const caseId = await seedCase(data, { lease });
        await expectRejected(casePaths(caseId, ['takip-talebi', 'odeme-emri']), 'KIRA_BILGISI_EKSIK', ['kira türü', 'sözleşme şekli', 'yıllık kira bedeli']);
      }
    });

    it('kira dosyasında icra emri: ilam bilgisi tamsa üretilir ve uydurma kira değeri taşımaz; eksikse ilam nedeniyle durur', async () => {
      const caseId = await seedCase({ subCategory: 'KIRA' }, { lease: true, items: [TAM_ILAM] });
      await expectProduced(casePaths(caseId, ['icra-emri']));
      for (const format of ['xml', 'udf']) {
        const output = raw(await call(['x', 'GET', `/template-engine/case/${caseId}/${format}?type=icra-emri`]));
        expect(output).not.toMatch(/Adi Kira|Yazılı/);
      }
      await expectRejected(casePaths(await seedCase({ subCategory: 'KIRA' }, { lease: true }), ['icra-emri']), 'ILAM_BILGISI_EKSIK', ['mahkeme adı']);
    });
  });

  describe('S18-e kambiyoda belge türü', () => {
    const CEK = { instrumentType: 'CEK', serialNo: 'S-1', amount: 1000, currency: 'TRY', issueDate: new Date('2026-01-02') };

    it('çek mi senet mi belli değilse hiçbir belge hiçbir yoldan üretilmez', async () => {
      await expectRejected(casePaths(await seedCase({ proceedingType: 'CAMBIO' })), 'BELGE_TURU_BELIRSIZ', ['belge türü']);
    });

    it('çek ve senet birlikte kayıtlıysa tür seçilmez, belge üretilmez', async () => {
      const caseId = await seedCase({ proceedingType: 'CAMBIO' }, { instruments: [CEK, { ...CEK, instrumentType: 'BONO', serialNo: 'S-2' }] });
      await expectRejected(casePaths(caseId, ['takip-talebi', 'odeme-emri']), 'BELGE_TURU_BELIRSIZ', ['belge türü']);
    });

    it('türü belli kambiyo dosyası üretilmeye devam eder', async () => {
      const KANUNI = { metadata: { interestTypeSource: 'REQUEST_EXPLICIT' } }; // kanuni faiz açıkça seçilmiş (soru 22-A: ticari faizde belge çıkmaz)
      // Kambiyo ödeme emrinin UYAP belge kodu doğrulanmadı: yalnız XML / UDF ödeme emri durur, kalan her biçim çıkar
      const kodsuz = ([yol]: Path) => /odeme-emri/.test(yol) && /xml|udf/i.test(yol);
      const yollar = casePaths(await seedCase({ proceedingType: 'CAMBIO', ...KANUNI }, { instruments: [CEK] }), ['takip-talebi', 'odeme-emri']);
      expect(yollar.filter(kodsuz).length).toBeGreaterThan(0);
      await expectProduced(yollar.filter((yol) => !kodsuz(yol)));
      await expectRejected(yollar.filter(kodsuz), 'ODEME_EMRI_BELGE_KODU_YOK', []);
      const senet = await seedCase({ proceedingType: 'CAMBIO', type: 'BOND', ...KANUNI });
      const senetYollari = casePaths(senet, ['takip-talebi', 'odeme-emri']);
      await expectProduced(senetYollari.filter((yol) => !kodsuz(yol)));
      await expectRejected(senetYollari.filter(kodsuz), 'ODEME_EMRI_BELGE_KODU_YOK', []);
      const metin = String(json(await call(['', 'GET', `/template-engine/takip-talebi/case/${senet}`])).content);
      expect(metin).toContain('(YASAL)');
      expect(metin).not.toMatch(/ticari faiz/i);
    });
  });

  /** Ortak kapının DIŞINDA kalan üreticiler: dosya UYAP çıktıları ve eski belge uçları. İlam / kira bölümü yazmazlar. */
  const outsidePaths = (caseId: string): Path[] => [
    ['UYAP dışa aktarım indir', 'GET', `/uyap-export/download/${caseId}`],
    ['UYAP XML', 'GET', `/uyap/xml/case/${caseId}`],
    ['UYAP XML indir', 'GET', `/uyap/xml/case/${caseId}/download`],
    ['eski ödeme emri', 'GET', `/documents/case/${caseId}/payment-order`],
    ['eski UYAP XML', 'GET', `/documents/case/${caseId}/uyap-xml`],
    ['şablon takip talebi', 'GET', `/documents/case/${caseId}/generate/${templateCodes[0]}`],
    ['şablon ödeme emri', 'GET', `/documents/case/${caseId}/generate/${templateCodes[1]}`],
  ];
  let templateCodes: string[] = [];
  /** Faiz istenmeyen masraf kalemi: UYAP çıktısının faiz karşılaştırması (S19) bu dosyada farka takılmaz. */
  const FAIZSIZ: ItemSeed = { extra: { itemType: 'EXPENSE', interestAccrualStatus: 'NO_INTEREST', interestType: null, interestStartDate: null } };

  beforeAll(async () => {
    templateCodes = [`TAKIP_TALEBI_SENTETIK_${suffix}`, `ODEME_EMRI_SENTETIK_${suffix}`, `DILEKCE_SENTETIK_${suffix}`];
    const categories = ['TAKIP_TALEBI', 'ODEME_EMRI', 'DIGER'] as const;
    for (const [index, code] of templateCodes.entries()) {
      await prisma.documentTemplate.create({
        data: { code, name: code, title: code, category: categories[index], templateContent: `Dosya: {{case.fileNumber}}${index === 1 ? ' {{paymentOrderNotice}}' : ''}` } as never,
      });
    }
  });
  afterAll(async () => {
    await prisma.documentTemplate.deleteMany({ where: { code: { in: templateCodes } } });
  });

  async function expectOutsideRejected(caseId: string, fragment: string) {
    const results = [];
    for (const path of outsidePaths(caseId)) {
      const res = await call(path);
      results.push({ yol: path[0], durum: res.status, neden: res.status === 400 && String(json(res).message).includes(fragment) });
    }
    expect(results).toEqual(outsidePaths(caseId).map(([yol]) => ({ yol, durum: 400, neden: true })));

    const single = await post('/uyap-export/single', { caseId });
    expect({ success: single.body.success, xml: single.body.xml }).toEqual({ success: false, xml: undefined });
    expect(String(single.body.errors)).toContain(fragment);
    const validation = await get(`/uyap-export/validate/${caseId}`);
    expect(validation.body.isValid).toBe(false);
    expect(String(validation.body.errors)).toContain(fragment);
    const submit = await post(`/uyap/xml/submit/${caseId}`);
    expect(submit.status).toBeGreaterThanOrEqual(400);

    // Toplu istekte tek ret bütün çıktıyı durdurur
    const saglam = await seedCase({ proceedingType: 'GENERAL_EXECUTION' }, { items: [FAIZSIZ] });
    const batch = await post('/uyap-export/batch', { caseIds: [saglam, caseId] });
    expect({ success: batch.body.success, xml: batch.body.xml, count: batch.body.caseCount }).toEqual({ success: false, xml: undefined, count: 0 });
    expect((await post('/uyap-export/batch/download', { caseIds: [saglam, caseId] })).status).toBe(400);
    expect(await prisma.auditLog.count({ where: { tenantId, entityId: caseId } })).toBe(0);
  }

  describe('ortak kapı dışındaki uçlar', () => {
    it.each([
      ['ilamlı', { proceedingType: 'JUDGMENT_ENFORCEMENT' }],
      ['nafaka', { subCategory: 'NAFAKA' }],
    ])('%s dosya: ilam bölümünü yazmayan hiçbir uç çıktı vermez (ilam bilgisi tam olsa da)', async (_ad, data) => {
      await expectOutsideRejected(await seedCase(data, { items: [TAM_ILAM] }), 'ilam bölümü');
    });

    it('kira dosyası: kira bilgisini yazmayan hiçbir uç çıktı vermez', async () => {
      await expectOutsideRejected(await seedCase({ subCategory: 'KIRA' }, { lease: true }), 'Kira bilgisi');
    });

    it('ilamsız dosya: aynı uçlar çalışmaya devam eder; ilamlı dosyada takip belgesi olmayan şablon da çalışır', async () => {
      const caseId = await seedCase({ proceedingType: 'GENERAL_EXECUTION' }, { items: [FAIZSIZ] });
      await expectProduced(outsidePaths(caseId));
      expect((await post('/uyap-export/single', { caseId })).body).toMatchObject({ success: false, code: KAPI, errors: [KAPI_ILETISI] });
      // Asıl alacağa faiz isteniyorsa faiz türü / oranı / günü yazmayan eski XML de çıkmaz
      const eskiXml = await call(['eski UYAP XML', 'GET', `/documents/case/${await seedCase({ proceedingType: 'GENERAL_EXECUTION' })}/uyap-xml`]);
      expect({ status: eskiXml.status, code: json(eskiXml).code }).toEqual({ status: 400, code: 'UYAP_TAKIP_TALEBI_FAIZ_FARKI' });
      expect((await post('/uyap-export/batch', { caseIds: [caseId] })).body).toMatchObject({ success: false, caseCount: 0, code: KAPI, errors: [KAPI_ILETISI] });
      const ilamli = await seedCase({ proceedingType: 'JUDGMENT_ENFORCEMENT' }, { items: [TAM_ILAM] });
      await expectProduced([['dilekçe şablonu', 'GET', `/documents/case/${ilamli}/generate/${templateCodes[2]}`]]);
    });
  });

  /** Yan yollar: takip yolu alanı ilamlı / kira demese de dosyanın başka alanı ya da kaydı öyle diyorsa çıktı durur. */
  describe('dosyadaki başka işaretler', () => {
    const IKI_BELGE = ['takip-talebi', 'odeme-emri'] as const;

    it.each<[string, Record<string, unknown>]>([
      ['dosya türü kira', { type: 'RENTAL' }],
      ['takip yolu tahliye', { executionPath: 'TAHLIYE' }],
      ['ikisi birlikte', { type: 'RENTAL', executionPath: 'TAHLIYE' }],
      ['kira türü, takip yolu ilamsız seçili (çelişki)', { type: 'RENTAL', proceedingType: 'GENERAL_EXECUTION' }],
      ['tahliye, takip yolu kambiyo seçili (çelişki)', { type: 'CHECK', proceedingType: 'CAMBIO', executionPath: 'TAHLIYE' }],
      ['kira alt türü, takip yolu ilamsız seçili (çelişki)', { subType: 'ILAMSIZ_KIRA', proceedingType: 'GENERAL_EXECUTION' }],
    ])('%s: hiçbir yol kira bilgisi olmadan çıktı vermez', async (_ad, data) => {
      const caseId = await seedCase(data);
      await expectRejected(casePaths(caseId, IKI_BELGE), 'KIRA_BILGISI_EKSIK', ['kira türü']);
      await expectOutsideRejected(caseId, 'Kira bilgisi');
    });

    it('düzenleme ekranının ucuyla kiraya çevrilen dosyada belge durur', async () => {
      const caseId = await seedCase({});
      expect((await request(app.getHttpServer()).put(`/cases/${caseId}`).set('x-test-user-id', adminId).send({ type: 'RENTAL' })).status).toBe(200);
      await expectRejected(casePaths(caseId, IKI_BELGE), 'KIRA_BILGISI_EKSIK', ['kira türü']);
    });

    it('kira işaretli dosyada ilam bilgisi tamsa icra emri üretilir', async () => {
      await expectProduced(casePaths(await seedCase({ type: 'RENTAL' }, { items: [TAM_ILAM] }), ['icra-emri']));
    });

    it.each<[string, Parameters<typeof seedCase>[1]]>([
      ['yarım ilam bilgisi taşıyan kalem', { items: [{ ilam: { mahkemeAdi: ILAM.mahkemeAdi } }] }],
      ['belge türü ilam olan kalem', { items: [{ extra: { sourceDocumentType: 'ILAM' } }] }],
      ['tam karar kaydı', { judgments: [TAM_KARAR] }],
    ])('takip yolu seçilmemiş, %s: takip yolunun seçilmesi istenir', async (_ad, options) => {
      const caseId = await seedCase({}, options);
      await expectRejected(casePaths(caseId, IKI_BELGE), 'TAKIP_YOLU_SECILMELI', ['ilam kaydı', 'takip türünü seçip']);
      await expectOutsideRejected(caseId, 'takip türünü seçip');
    });

    it('takip yolu seçilmemiş, kira kaydı var: takip yolunun seçilmesi istenir', async () => {
      const caseId = await seedCase({}, { lease: true });
      await expectRejected(casePaths(caseId, IKI_BELGE), 'TAKIP_YOLU_SECILMELI', ['kira kaydı']);
      await expectOutsideRejected(caseId, 'kira kaydı');
    });

    it('avukat ilamsız yolu açıkça seçtiyse ilam kaydı tek başına ret nedeni değildir; iptal kalemin ilamı sayılmaz', async () => {
      const secili = await seedCase({ proceedingType: 'GENERAL_EXECUTION' }, { items: [{ ...FAIZSIZ, ilam: ILAM }] });
      await expectProduced([...casePaths(secili, IKI_BELGE), ...outsidePaths(secili)]);
      await expectProduced(casePaths(await seedCase({}, { items: [{}, { ...TAM_ILAM, status: 'CANCELLED' }] }), IKI_BELGE));
    });

    describe('ilamsız yol açıkça seçilmiş ama ilam kaydı var (yalnız uyarı)', () => {
      const KOD = 'ILAMSIZ_SECILDI_ILAM_KAYDI_VAR';
      const UYARI = /ilam kaydı var.*ilamsız/;
      const ILAMSIZ = { proceedingType: 'GENERAL_EXECUTION' };
      const uyapUclari = (caseId: string) => outsidePaths(caseId).filter(([ad]) => ad.startsWith('UYAP XML'));
      const uyariKodu = async (path: Path) => {
        const res = await call(path);
        return { yol: path[0], uretildi: res.status < 300 || (/^UYAP|^UDF indir/.test(path[0]) && json(res).code === KAPI), kod: String(res.headers['x-takip-yolu-uyari'] ?? '').split(',').includes(KOD) };
      };

      it.each<[string, Parameters<typeof seedCase>[1]]>([
        ['kalemdeki ilam bilgisi', { items: [{ ...FAIZSIZ, ilam: ILAM }] }],
        ['belge türü karar olan kalem', { items: [{ extra: { ...FAIZSIZ.extra, sourceDocumentType: 'KARAR' } }] }],
        ['karar kaydı', { items: [FAIZSIZ], judgments: [TAM_KARAR] }],
      ])('%s: takip belgesi veren her yol üretir ve uyarır; dosya ve seçim değişmez', async (_ad, options) => {
        const caseId = await seedCase(ILAMSIZ, options);
        const once = await prisma.case.findUniqueOrThrow({ where: { id: caseId } });
        const yollar = [...casePaths(caseId, IKI_BELGE), ...uyapUclari(caseId)];
        const sonuc = [];
        for (const path of yollar) sonuc.push(await uyariKodu(path));
        expect(sonuc).toEqual(yollar.map(([yol]) => ({ yol, uretildi: true, kod: true })));

        const metin = (await get(`/template-engine/takip-talebi/case/${caseId}`)).body;
        expect(metin.pathWarnings).toEqual([expect.stringMatching(UYARI)]);
        expect(metin.content).not.toMatch(/ilam kaydı var/);
        const dogrulama = (await get(`/uyap-export/validate/${caseId}`)).body;
        expect(dogrulama).toMatchObject({ isValid: false, errors: [KAPI_ILETISI], warnings: expect.arrayContaining([expect.stringMatching(UYARI)]) });
        expect((await post('/uyap-export/batch', { caseIds: [caseId] })).body).toMatchObject({ success: false, errors: [KAPI_ILETISI], warnings: expect.arrayContaining([expect.stringMatching(UYARI)]) });
        expect(await prisma.case.findUniqueOrThrow({ where: { id: caseId } })).toEqual(once);
      });

      it('ilam kaydı yoksa, iptal edilmişse ya da yol ilamlıysa uyarı çıkmaz; icra emrinde de çıkmaz', async () => {
        const ilamsiz = await seedCase(ILAMSIZ, { items: [FAIZSIZ] });
        const iptal = await seedCase(ILAMSIZ, { items: [FAIZSIZ, { ...TAM_ILAM, status: 'CANCELLED' }] });
        const ilamli = await seedCase({ proceedingType: 'JUDGMENT_ENFORCEMENT' }, { items: [TAM_ILAM] });
        const yollar = [
          ...casePaths(ilamsiz, IKI_BELGE), ...uyapUclari(ilamsiz), ...casePaths(iptal, IKI_BELGE), ...uyapUclari(iptal), ...casePaths(ilamli, IKI_BELGE),
          ...casePaths(await seedCase(ILAMSIZ, { items: [TAM_ILAM] }), ['icra-emri']),
        ];
        const sonuc = [];
        for (const path of yollar) sonuc.push((await uyariKodu(path)).kod);
        expect(sonuc).toEqual(yollar.map(() => false));
        expect((await get(`/template-engine/takip-talebi/case/${ilamsiz}`)).body).not.toHaveProperty('pathWarnings');
        expect(String((await get(`/uyap-export/validate/${iptal}`)).body.warnings)).not.toMatch(UYARI);
      });

      it('başka büronun dosyası için uyarı üretilmez', async () => {
        const caseId = await seedCase(ILAMSIZ, { items: [TAM_ILAM] });
        const other = await prisma.tenant.create({ data: { id: `${tenantId}-b`, name: 'CI BELGE B', slug: `${tenantId}-b` } });
        const user = await prisma.user.create({ data: { tenantId: other.id, email: `belge-b-${suffix}@example.test`, name: 'Sentetik', surname: 'B', role: 'ADMIN' } });
        const res = await request(app.getHttpServer()).get(`/template-engine/takip-talebi/case/${caseId}`).set('x-test-user-id', user.id);
        expect({ hata: res.status >= 400, uyari: res.headers['x-takip-yolu-uyari'] }).toEqual({ hata: true, uyari: undefined });
        await prisma.tenant.delete({ where: { id: other.id } });
      });
    });

    it('türü belirsiz ya da karışık kambiyo dosyası kapı dışındaki uçlardan da çıkmaz; türü belli dosyada UYAP çıktıları senet bilgisini yazamadığı için durur, ötekiler çıkar', async () => {
      const cek = { instrumentType: 'CEK', serialNo: 'S-1', amount: 1000, currency: 'TRY', issueDate: new Date('2026-01-02') };
      const kambiyo = { proceedingType: 'CAMBIO' };
      await expectOutsideRejected(await seedCase(kambiyo), 'belge türü (çek / senet) belirlenemedi');
      await expectOutsideRejected(await seedCase(kambiyo, { instruments: [cek, { ...cek, instrumentType: 'BONO', serialNo: 'S-2' }] }), 'belge türü (çek / senet) belirlenemedi');
      // UYAP çıktıları çek / senedi yazamaz; yazmadan üretmek kambiyo dosyasını senetsiz, genel haciz mahiyetiyle göndermek olurdu.
      const dosyalar = [
        ...(await Promise.all(['CEK', 'SENET', 'BONO', 'POLICE'].map((instrumentType) => seedCase(kambiyo, { items: [FAIZSIZ], instruments: [{ ...cek, instrumentType }] })))),
        await seedCase({ ...kambiyo, type: 'BOND' }, { items: [FAIZSIZ] }), // senet kaydı hiç girilmemiş kambiyo takibi
        await seedCase({ proceedingType: 'GENERAL_EXECUTION' }, { items: [FAIZSIZ], instruments: [cek] }), // çeke dayanan genel haciz
      ];
      for (const caseId of dosyalar) {
        const yollar = outsidePaths(caseId);
        const uyap = yollar.filter(([ad]) => ad.startsWith('UYAP '));
        expect(uyap).toHaveLength(3);
        await expectRejected(uyap, 'LEGACY_UYAP_INSTRUMENT_DATA_UNAVAILABLE', ['çek / senet bilgilerini yazamadığı için UYAP dosyası oluşturulmadı', 'dosya sayfasından']);
        await expectProduced(yollar.filter((yol) => !uyap.includes(yol)));
        const gonderim = await post(`/uyap/xml/submit/${caseId}`);
        expect(gonderim.body).not.toMatchObject({ success: true });
        expect((await get(`/uyap-export/validate/${caseId}`)).body.isValid).toBe(false);
      }
    });
  });

  describe('dosyasız taslak (istemci gövdesi)', () => {
    const DRAFT_PATHS = ['takip-talebi', 'takip-talebi/preview', 'takip-talebi/download', 'takip-talebi/pdf', 'takip-talebi/word', 'takip-talebi/udf', 'takip-talebi/xml', 'odeme-emri'];
    const draft = (caseType: string, subCategory: string, executionPath = 'HACIZ') => ({
      fileNumber: 'TASLAK', filingDate: '2026-02-01', executionOffice: { name: 'Sentetik İcra Dairesi', city: 'İstanbul' },
      creditors: [{ type: 'COMPANY', name: 'Sentetik Alacaklı A.Ş.', address: 'Sentetik Adres' }], lawyers: [],
      debtors: [{ type: 'COMPANY', name: 'Sentetik Borçlu Ltd.', address: 'Sentetik Adres' }],
      claimItems: [{ type: 'PRINCIPAL', description: 'Asıl alacak', amount: 100, currency: 'TRY' }],
      totals: { principal: 100, interest: 0, fees: 0, total: 100, currency: 'TRY' },
      interestInfo: { type: 'YASAL', description: 'yasal faizi', variableRate: true },
      caseType, subCategory, executionPath,
    });
    const statuses = async (paths: string[], body: object) => {
      const out: Record<string, unknown> = {};
      for (const path of paths) {
        const res = await post(`/template-engine/${path}`, body).responseType('blob');
        out[path] = res.status === 400 ? json(res).code ?? json(res).message : res.status;
      }
      return out;
    };
    const all = (paths: string[], value: unknown) => Object.fromEntries(paths.map((p) => [p, value]));

    it.each([['ILAMLI', 'GENEL'], ['GENEL', 'ILAMLI'], ['ILAMSIZ', 'ILAM'], ['ILAMLI', 'ILAMSIZ'], ['GENERAL_EXECUTION', 'NAFAKA']])(
      'etiket %s / %s: ilam alanı olmayan taslak hiçbir biçimde üretilmez',
      async (caseType, subCategory) => {
        expect(await statuses([...DRAFT_PATHS, 'icra-emri'], draft(caseType, subCategory))).toEqual(all([...DRAFT_PATHS, 'icra-emri'], 'ILAM_BILGISI_EKSIK'));
      },
    );

    it('kira etiketli taslak üretilmez', async () => {
      expect(await statuses(DRAFT_PATHS, draft('ILAMSIZ', 'KIRA'))).toEqual(all(DRAFT_PATHS, 'KIRA_BILGISI_EKSIK'));
      expect(await statuses(DRAFT_PATHS, draft('KIRA', 'GENEL'))).toEqual(all(DRAFT_PATHS, 'KIRA_BILGISI_EKSIK'));
      expect(await statuses(DRAFT_PATHS, draft('RENTAL', 'GENEL'))).toEqual(all(DRAFT_PATHS, 'KIRA_BILGISI_EKSIK'));
      expect(await statuses(DRAFT_PATHS, draft('ILAMSIZ', 'GENEL', 'TAHLIYE'))).toEqual(all(DRAFT_PATHS, 'KIRA_BILGISI_EKSIK'));
    });

    it('kambiyo taslağında belge türü belirsizse hiçbir biçim üretilmez; tür belliyse üretilir', async () => {
      expect(await statuses(DRAFT_PATHS, draft('KAMBIYO', 'GENEL'))).toEqual(all(DRAFT_PATHS, 'BELGE_TURU_BELIRSIZ'));
      // Metin biçimi de faizi seçilen türle yazar: "ticari faizi" sabit sözü kalmadı, hiçbir biçim çelişkiyle durmaz
      expect(await statuses(DRAFT_PATHS, draft('KAMBIYO', 'SENET'))).toEqual(all(DRAFT_PATHS, 201));
      const metin = await post('/template-engine/takip-talebi', draft('KAMBIYO', 'SENET'));
      expect(String(metin.body.content)).toContain('(YASAL)');
      expect(String(metin.body.content)).not.toMatch(/ticari faiz/i);
    });

    it('ilamsız taslak üretilir; icra emri taslağı ilam bilgisi taşıyamadığından üretilmez', async () => {
      expect(await statuses(DRAFT_PATHS, draft('ILAMSIZ', 'GENEL'))).toEqual(all(DRAFT_PATHS, 201));
      expect(await statuses(['icra-emri'], draft('ILAMSIZ', 'GENEL'))).toEqual({ 'icra-emri': 'ILAM_BILGISI_EKSIK' });
    });
  });
});

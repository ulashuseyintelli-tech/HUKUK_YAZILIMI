jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { aktarimMetni, eTakipXml, KAPI, KAPI_ILETISI } from '../../uyap/__tests__/uyap-ic-veri';
import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AuthGuard } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import * as AdmZip from 'adm-zip';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { SABIT_METINLER, metinOnayla } from '../../../../test/belge-metni-onayi';
import { grantClientFinance } from '../../../../test/finance-access';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { StorageModule } from '../../../common/storage/storage.module';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { CaseModule } from '../../case/case.module';
import { ClaimItemService } from '../../claim-item/claim-item.service';
import { DocumentModule } from '../../document/document.module';
import { ErrorLogModule } from '../../error-log/error-log.module';
import { MetricsRegistryModule } from '../../metrics-registry/metrics-registry.module';
import { syntheticTckn } from '../../office-approval/__tests__/synthetic-tckn.fixture';
import { PdfModule } from '../../pdf/pdf.module';
import { UyapExportModule } from '../../uyap-export/uyap-export.module';
import { UyapModule } from '../../uyap/uyap.module';
import { getClaimItemTypeLabel } from '../template-case-classification';
import { TemplateEngineModule } from '../template-engine.module';
import { extractPdfText } from './pdf-text-extract';

/**
 * Soru 6-A (owner kararı 27.12.2026) — doğrulanmış oran yüklenene kadar faiz oranı basan hiçbir takip belgesi üretilmez; faiz
 * istenmeyen dosyanın belgesi faiz isteği olmadan çıkar. GERÇEK HTTP + disposable PostgreSQL. Bütün değerler sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) {
  throw new Error('INTEREST-RATE-UNVERIFIED DB gate blocked: CI requires an approved TEST_DATABASE_URL.');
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
const KOD = 'INTEREST_RATE_UNAVAILABLE';
/** Belgede faiz isteği ya da oran kalıntısı. */
const FAIZ_IZI = /faizi ile|YILLIK|değişen oranlarda|%\s?24|24,00|<InterestInfo>|Faiz Bilgileri|"interestInfo"/;

describeWithDisposableDb('Doğrulanmamış faiz oranı belgeye basılmaz (HTTP + disposable PostgreSQL)', () => {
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

    tenantId = `test-ci-oran-${suffix}`;
    await prisma.tenant.create({ data: { id: tenantId, name: 'CI ORAN', slug: tenantId } });
    await prisma.office.create({ data: { tenantId, name: 'Sentetik büro' } }); // oran satırı yok
    adminId = (
      await prisma.user.create({ data: { tenantId, email: `oran-${suffix}@example.test`, name: 'Sentetik', surname: 'Yönetici', role: 'ADMIN' } })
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
    await prisma.tenant.deleteMany({ where: { id: tenantId } }).catch(() => undefined);
    await prisma.$disconnect();
  });

  const get = (path: string) => request(app.getHttpServer()).get(path).set('x-test-user-id', adminId);
  const post = (path: string, body: object = {}) => request(app.getHttpServer()).post(path).set('x-test-user-id', adminId).send(body);
  const call = ([, method, path]: Path) => (method === 'GET' ? get(path) : post(path)).responseType('blob');
  const json = (res: { body: unknown }): Record<string, any> =>
    Buffer.isBuffer(res.body) ? JSON.parse((res.body as Buffer).toString('utf8')) : (res.body as Record<string, any>);

  const FAIZLI = { interestAccrualStatus: 'ACCRUES', interestType: 'YASAL', interestRate: 24, interestStartDate: new Date('2026-02-01') };
  const BELIRSIZ = { interestAccrualStatus: 'UNKNOWN' };
  const FAIZSIZ = { interestAccrualStatus: 'NO_INTEREST', noInterestReason: 'Sentetik gerekçe' };

  async function seedCase(data: Record<string, unknown>, items: Array<Record<string, unknown>>, extra: { instrument?: string } = {}): Promise<string> {
    const { id: caseId } = await prisma.case.create({
      data: {
        tenantId, fileNumber: `ORN-${suffix}-${++sequence}`, type: 'GENERAL_EXECUTION', proceedingType: 'GENERAL_EXECUTION', currency: 'TRY', clientId,
        startDate: new Date('2026-02-01'), caseDate: new Date('2026-02-01'), interestType: 'YASAL', ...data,
      } as never,
    });
    await prisma.caseClient.create({ data: { caseId, clientId } });
    await prisma.caseDebtor.create({ data: { caseId, debtorId } });
    for (const item of items) {
      const { id: claimItemId } = await prisma.claimItem.create({
        data: {
          tenantId, caseId, itemType: 'PRINCIPAL', originalAmount: 1000, demandedAmount: 1000, amount: 1000, currency: 'TRY',
          description: 'Sentetik asıl alacak', dueDate: new Date('2026-02-01'), status: 'ACTIVE', ...item,
        } as never,
      });
      // Asıl alacak ve masrafın eski dosya satırı da vardır ve kaleme bağlıdır (olağan dosya)
      if (!item.itemType || item.itemType === 'EXPENSE') {
        const faizli = !item.itemType && item.interestAccrualStatus === 'ACCRUES';
        const { id: sourceDueId } = await prisma.due.create({
          data: {
            caseId, type: item.itemType ?? 'PRINCIPAL', amount: 1000, currency: 'TRY', description: 'Sentetik asıl alacak', dueDate: new Date('2026-02-01'),
            interestType: faizli ? 'YASAL' : null, interestRate: faizli ? 24 : null, interestStartDate: faizli ? new Date('2026-02-01') : null,
          } as never,
        });
        await prisma.claimItem.update({ where: { id: claimItemId }, data: { metadata: { dueSync: { sourceDueId } } } });
      }
    }
    if (extra.instrument) await prisma.caseInstrument.create({ data: { tenantId, caseId, instrumentType: extra.instrument, serialNo: 'SNT-1', issueDate: new Date('2026-01-05'), amount: 1000, currency: 'TRY' } as never });
    return caseId;
  }

  /** Oran basan yollar: takip talebinin her biçimi; XML ve UDF her belge türünde. */
  const ratePaths = (caseId: string): Path[] => [
    ['metin', 'GET', `/template-engine/takip-talebi/case/${caseId}`],
    ['PDF', 'GET', `/template-engine/case/${caseId}/pdf?type=takip-talebi`],
    ['Word', 'GET', `/template-engine/case/${caseId}/word?type=takip-talebi`],
    ['merkezi DOCX', 'POST', `/template-engine/cases/${caseId}/documents/docx?type=takip-talebi`],
    ['merkezi PDF', 'POST', `/template-engine/cases/${caseId}/documents/pdf?type=takip-talebi`],
    ['eski PDF ucu', 'GET', `/pdf/takip-talebi/${caseId}`],
    ...(['takip-talebi', 'odeme-emri'] as const).flatMap((kind): Path[] => [
      [`XML ${kind}`, 'GET', `/template-engine/case/${caseId}/xml?type=${kind}`],
      [`UDF ${kind}`, 'GET', `/template-engine/case/${caseId}/udf?type=${kind}`],
      [`UDF indir ${kind}`, 'GET', `/template-engine/case/${caseId}/udf/download?type=${kind}`],
      [`merkezi XML ${kind}`, 'POST', `/template-engine/cases/${caseId}/documents/xml?type=${kind}`],
    ]),
  ];
  const orderPaths = (caseId: string): Path[] => [
    ['metin', 'GET', `/template-engine/odeme-emri/case/${caseId}`],
    ['PDF', 'GET', `/template-engine/case/${caseId}/pdf?type=odeme-emri`],
    ['Word', 'GET', `/template-engine/case/${caseId}/word?type=odeme-emri`],
  ];

  async function outcomes(paths: Path[]) {
    const out: Record<string, unknown> = {};
    for (const path of paths) {
      const res = await call(path);
      out[path[0]] = res.status === 400 ? json(res).code : res.status < 300 ? 'ÜRETİLDİ' : res.status;
    }
    return out;
  }
  /** `.udf` indirme ucu dosya vermez (D08-03): öteki yollar üretilirken yalnız genel kapıyı söyler, dosyanın kendi engeli varsa onu. */
  const all = (paths: Path[], value: unknown) => Object.fromEntries(paths.map(([name]) => [name, value === 'ÜRETİLDİ' && name.startsWith('UDF indir') ? KAPI : value]));

  /** Belgenin okunur metni (PDF / Word açılarak). */
  async function contentOf(path: Path): Promise<string> {
    const res = await call(path);
    expect({ yol: path[0], durum: res.status < 300 }).toEqual({ yol: path[0], durum: true });
    const body = Buffer.isBuffer(res.body) ? res.body : Buffer.from(JSON.stringify(res.body));
    if (body.subarray(0, 4).toString() === '%PDF') return extractPdfText(body).text;
    if (body.subarray(0, 2).toString() === 'PK') return new AdmZip(body).getEntry('word/document.xml')!.getData().toString('utf8');
    return body.toString('utf8');
  }

  describe('faiz istenen dosya', () => {
    it('oran basan bütün belge yolları durur; neden sade söylenir; belge kaydı ve erişim izi oluşmaz', async () => {
      const caseId = await seedCase({}, [FAIZLI]);
      expect(await outcomes(ratePaths(caseId))).toEqual(all(ratePaths(caseId), KOD));
      const { message } = json(await call(ratePaths(caseId)[0]));
      expect(message).toContain('oranı büronun oran tablosunda doğrulanmış olarak yok');
      expect(message).not.toMatch(/%|24/);
      // B-5: dosya sayfasındaki kart aynı durma için aynı metni yazar
      expect((await get(`/template-engine/cases/${caseId}/uyap-farki`)).body.engeller).toEqual([message]);
      expect(await prisma.documentArtifact.count({ where: { tenantId, caseId } })).toBe(0);
      expect(await prisma.auditLog.count({ where: { tenantId, entityId: caseId } })).toBe(0);
    });

    it('oran basmayan ödeme emri de aynı nedenle bekler', async () => {
      const caseId = await seedCase({}, [FAIZLI]);
      expect(await outcomes(orderPaths(caseId))).toEqual(all(orderPaths(caseId), KOD));
    });

    it.each<[string, Record<string, unknown>, Array<Record<string, unknown>>]>([
      ['faiz durumu belirlenmemiş asıl alacak', {}, [BELIRSIZ]],
      ['iki asıl alacaktan biri faizli', {}, [FAIZSIZ, FAIZLI]],
      ['yalnız yan kalem faiz işletiyor', {}, [FAIZSIZ, { ...FAIZLI, itemType: 'EXPENSE' }]],
      // Yeni dosya ekranı faiz seçilen kalemi "belirlenmedi" + faiz türüyle yazar
      ...(['ATTORNEY_FEE', 'YARGILAMA_GIDERI', 'CONTRACTUAL_PENALTY', 'PENALTY', 'OTHER'] as const).map(
        (itemType): [string, Record<string, unknown>, Array<Record<string, unknown>>] => [`yalnız yan alacak (${itemType}), faiz türü seçili`, {}, [{ itemType, ...BELIRSIZ, interestType: 'YASAL' }]],
      ),
      ['yan alacakta yalnız ayrıntılı faiz türü kayıtlı (akdi)', {}, [{ itemType: 'PENALTY', ...BELIRSIZ, interestTypeCode: 'CONTRACTUAL' }]],
      ['asıl alacak faizsiz, yan alacakta faiz türü seçili', {}, [FAIZSIZ, { itemType: 'PENALTY', ...BELIRSIZ, interestType: 'YASAL' }]],
      ['kalem kaydı olmayan eski dosya', { principalAmount: 1000 }, []],
      ['türü açıkça seçilmiş ticari faiz', { interestType: 'TICARI' }, [{ ...FAIZLI, interestType: 'TICARI', interestRate: 48 }]],
      ['dosyada serbest faiz açıklaması var', { interestDescription: 'YILLIK %24 yasal' }, [FAIZLI]],
    ])('%s: üretilmez', async (_ad, data, items) => {
      const caseId = await seedCase(data, items);
      expect(await outcomes(ratePaths(caseId))).toEqual(all(ratePaths(caseId), KOD));
    });

    it.each([['SENET', 'BOND'], ['CEK', 'CHECK']])('kambiyo (%s): oran yazmayan metin ve ondan kurulan eski PDF dahil bütün biçimler aynı nedenle durur (54-A)', async (instrument, type) => {
      const caseId = await seedCase({ type, proceedingType: 'CAMBIO' }, [FAIZLI], { instrument });
      expect(await outcomes(ratePaths(caseId))).toEqual(all(ratePaths(caseId), KOD));
      expect(await outcomes(orderPaths(caseId))).toEqual(all(orderPaths(caseId), KOD));
    });

    it.each<[string, Array<Record<string, unknown>>]>([
      ['iki asıl alacak', [FAIZSIZ, FAIZLI]],
      ['belirlenmemiş asıl alacak ve faizsiz çek tazminatı', [BELIRSIZ, { itemType: 'CHECK_PENALTY', ...FAIZSIZ }]],
    ])('karma kambiyo (%s): metin ve eski PDF dahil ödeme emri dahil bütün yollar durur', async (_ad, items) => {
      const caseId = await seedCase({ type: 'BOND', proceedingType: 'CAMBIO' }, items, { instrument: 'SENET' });
      expect(await outcomes(ratePaths(caseId))).toEqual(all(ratePaths(caseId), KOD));
      expect(await outcomes(orderPaths(caseId))).toEqual(all(orderPaths(caseId), KOD));
    });

    it('zorunlu bilgi eksikse önce o söylenir (tek kapı, sıra korunur)', async () => {
      const caseId = await seedCase({ proceedingType: 'JUDGMENT_ENFORCEMENT' }, [FAIZLI]);
      expect(json(await call(ratePaths(caseId)[0])).code).toBe('ILAM_BILGISI_EKSIK');
    });
  });

  describe('onay bekleyen "faiz işler" beyanı', () => {
    const BEKLIYOR = 'FAIZ_BEYANI_ONAY_BEKLIYOR';
    let lawyerUserId: string;
    let lawyerId: string;
    beforeAll(async () => {
      const office = await prisma.office.findFirstOrThrow({ where: { tenantId } });
      lawyerUserId = (await prisma.user.create({ data: { tenantId, email: `oran-av-${suffix}@example.test`, name: 'Sentetik', surname: 'Avukat', role: 'USER' } })).id;
      lawyerId = (await prisma.lawyer.create({ data: { tenantId, officeId: office.id, userId: lawyerUserId, name: 'Sentetik', surname: 'Avukat', lawyerRank: 'AUTHORIZED', tckn: syntheticTckn(1) } })).id;
      await grantClientFinance(prisma, tenantId, lawyerUserId, clientId); // beyan alacak kalemini değiştirir (soru 61-A)
    });
    // Beyan gerçek yoldan verilir: kalem değişikliği ikinci kişinin onayını bekler, kalem kaydı değişmez.
    const FAIZ_ISLER = { interestAccrualStatus: 'ACCRUES', interestType: 'YASAL', interestStartDate: '2026-02-01', interestStartDateProvenance: 'JUDGMENT_FINALIZATION_DATE' };
    const declare = async (caseId: string, patch: object = FAIZ_ISLER) => {
      await prisma.caseLawyer.create({ data: { caseId, lawyerId, role: 'ASSIGNED', casePermissions: { canEditFinance: true } } });
      const item = await prisma.claimItem.findFirstOrThrow({ where: { caseId }, orderBy: { createdAt: 'desc' } });
      const sent = await app.get(ClaimItemService, { strict: false }).updateFromUser(tenantId, lawyerUserId, item.id, patch as never);
      expect(sent.approvalRequired).toBe(true);
      return prisma.officeApprovalRequest.findFirstOrThrow({ where: { tenantId, targetRef: item.id, status: 'PENDING_APPROVAL' } });
    };

    it.each<[string, Record<string, unknown>, Array<Record<string, unknown>>, { instrument?: string }]>([
      ['türü belirsiz yan alacak', {}, [{ itemType: 'YARGILAMA_GIDERI', ...BELIRSIZ }], {}],
      ['faizsiz kayıtlı asıl alacak (kambiyo metni dahil)', { type: 'BOND', proceedingType: 'CAMBIO' }, [FAIZSIZ], { instrument: 'SENET' }],
    ])('%s: faiz taşıyan her belge ve UYAP durur; talep reddedilince kalemin kendi kaydı uygulanır', async (_ad, data, items, extra) => {
      const caseId = await seedCase(data, items, extra);
      const istek = await declare(caseId);
      expect(await outcomes(ratePaths(caseId))).toEqual(all(ratePaths(caseId), BEKLIYOR));
      expect(json(await call(ratePaths(caseId)[0])).message).toContain('onay bekliyor');
      expect(await outcomes(orderPaths(caseId))).toEqual(all(orderPaths(caseId), BEKLIYOR));
      expect((await get(`/uyap/xml/case/${caseId}`)).status).toBe(400);
      await prisma.officeApprovalRequest.update({ where: { id: istek.id }, data: { status: 'REJECTED', decidedAt: new Date() } });
      // Kambiyo ödeme emrinin UYAP belge kodu doğrulanmadı: o biçim faiz engeli kalkınca da çıkmaz
      const kodsuz = extra && items[0] === FAIZSIZ ? ratePaths(caseId).filter(([yol]) => yol.endsWith('odeme-emri')) : [];
      expect(await outcomes(ratePaths(caseId))).toEqual({ ...all(ratePaths(caseId), items[0] === FAIZSIZ ? 'ÜRETİLDİ' : 'FAIZ_DURUMU_BELIRSIZ'), ...all(kodsuz, 'ODEME_EMRI_BELGE_KODU_YOK') });
    });

    it('yan alacağa yalnız faiz türü seçen talep de belgeyi durdurur; faizle ilgisiz talep durdurmaz', async () => {
      const [turlu, tutar] = [await seedCase({}, [{ itemType: 'YARGILAMA_GIDERI', ...BELIRSIZ }]), await seedCase({}, [{ itemType: 'YARGILAMA_GIDERI', ...FAIZSIZ }])];
      await declare(turlu, { interestType: 'YASAL' });
      expect(await outcomes(ratePaths(turlu))).toEqual(all(ratePaths(turlu), BEKLIYOR));
      await declare(tutar, { amount: 900 });
      expect(await outcomes(ratePaths(tutar))).toEqual(all(ratePaths(tutar), 'ÜRETİLDİ'));
    });
  });

  describe('belgeye girecek alacak yok', () => {
    it.each<[string, Record<string, unknown>, Array<Record<string, unknown>>]>([
      ['hiç alacak girilmemiş', {}, []],
      ['tek kalemin tutarı sıfır', {}, [{ ...FAIZSIZ, originalAmount: 0, demandedAmount: 0, amount: 0 }]],
    ])('%s: takip talebi ve ödeme emri 0,00 TL çıkmaz, eksik söylenir (69-A a)', async (_ad, data, items) => {
      const caseId = await seedCase(data, items);
      const paths = [...ratePaths(caseId), ...orderPaths(caseId).map(([name, method, path]): Path => [`emir ${name}`, method, path])];
      expect(await outcomes(paths)).toEqual(all(paths, 'ALACAK_KALEMI_YOK'));
      expect(json(await call(paths[0])).message).toContain('alacak kalemi girilmemiş');
      expect(await prisma.documentArtifact.count({ where: { tenantId, caseId } })).toBe(0);
    });

    it.each<[string, Array<Record<string, unknown>>]>([
      ['hiç alacak girilmemiş', []],
      ['kalemlerin hepsi iptal, ayrıca alacak satırı yok', [{ ...FAIZSIZ, status: 'CANCELLED', itemType: 'PRINCIPAL' }]],
    ])('%s: UYAP dışa aktarımı alacaksız dosya vermez', async (_ad, items) => {
      const caseId = await seedCase({}, items);
      const saglam = await seedCase({}, [FAIZSIZ]);
      expect((await get(`/uyap-export/download/${caseId}`)).status).toBe(400);
      for (const [path, body] of [['/uyap-export/single', { caseId }], ['/uyap-export/batch', { caseIds: [saglam, caseId] }]] as const) {
        const { success, xml, errors } = (await post(path, body)).body;
        expect({ path, success, xml }).toEqual({ path, success: false, xml: undefined });
        expect(JSON.stringify(errors)).toMatch(/alacak/);
      }
      expect((await post('/uyap-export/batch/download', { caseIds: [saglam, caseId] })).status).toBe(400);
      for (const path of ['', '/download']) expect((await get(`/uyap/xml/case/${caseId}${path}`)).status).toBe(400);
    });

    it('eski alacak satırı olmayan etkin kalem dışa aktarımda eksik kalmaz', async () => {
      const caseId = await seedCase({}, [{ ...FAIZSIZ, itemType: 'PRINCIPAL' }]); // açık tür: `seedCase` eski satır yazmaz
      expect(await aktarimMetni(app, caseId, tenantId, adminId)).toContain('1.000,00 TRY');
    });

    it('kalemlerin hepsi iptal / feragat: takip talebi ve ödeme emri UYAP ile aynı nedenle durur', async () => {
      const caseId = await seedCase({}, [{ ...FAIZSIZ, status: 'CANCELLED' }, { ...FAIZSIZ, status: 'WAIVED' }]);
      const paths = [...ratePaths(caseId), ...orderPaths(caseId).map(([name, method, path]): Path => [`emir ${name}`, method, path])];
      expect(await outcomes(paths)).toEqual(all(paths, 'UYAP_ETKIN_ALACAK_YOK'));
      expect(json(await call(paths[0])).message).toContain('belge oluşturulmadı');
    });
  });

  describe('faiz istenip istenmediği yazılmamış yan alacak (69-A b)', () => {
    const BELIRLENMEDI = 'FAIZ_DURUMU_BELIRSIZ';

    it.each(['CONTRACTUAL_PENALTY', 'PENALTY', 'CHECK_PENALTY', 'ATTORNEY_FEE', 'YARGILAMA_GIDERI', 'OTHER', 'EXPENSE'])('%s: takip talebi, XML / UDF ve UYAP durur, kalem adıyla söylenir; ödeme emri de faizsiz çıkmaz', async (itemType) => {
      const caseId = await seedCase({}, [FAIZSIZ, { itemType, ...BELIRSIZ }]);
      expect(await outcomes(ratePaths(caseId))).toEqual(all(ratePaths(caseId), BELIRLENMEDI));
      const { message } = json(await call(ratePaths(caseId)[0]));
      expect(message).toContain(getClaimItemTypeLabel(itemType));
      expect(message).not.toMatch(/\d/);
      expect(await outcomes(orderPaths(caseId))).toEqual(all(orderPaths(caseId), BELIRLENMEDI));
      for (const path of [`/uyap-export/download/${caseId}`, `/uyap/xml/case/${caseId}`, `/uyap/xml/case/${caseId}/download`]) {
        const res = await get(path);
        expect({ path, durum: res.status, neden: JSON.stringify(res.body).includes('faiz istenip istenmediği yazılmamış') }).toEqual({ path, durum: 400, neden: true });
      }
    });

    it('eksik önce söylenir: faizli asıl alacağın yanında da kalem adı verilir; "faiz işlemez" yazılınca belge çıkar', async () => {
      const karma = await seedCase({}, [FAIZLI, { itemType: 'PENALTY', ...BELIRSIZ }]);
      expect(await outcomes(ratePaths(karma))).toEqual(all(ratePaths(karma), BELIRLENMEDI));
      const caseId = await seedCase({}, [FAIZSIZ, { itemType: 'PENALTY', ...BELIRSIZ }]);
      await prisma.claimItem.updateMany({ where: { caseId, itemType: 'PENALTY' }, data: { interestAccrualStatus: 'NO_INTEREST' } });
      // Eski dosya satırı olmayan yan alacağı UYAP dosyası da kalemden yazar; iki belge aynıdır
      expect(await outcomes(ratePaths(caseId))).toEqual(all(ratePaths(caseId), 'ÜRETİLDİ'));
      expect(await aktarimMetni(app, caseId, tenantId, adminId)).toMatch(/1\.000,00 TRY[\s\S]*1\.000,00 TRY/);
      const olagan = await seedCase({}, [FAIZSIZ, { itemType: 'PENALTY', ...FAIZSIZ }]);
      await prisma.due.create({ data: { caseId: olagan, type: 'TAZMINAT', amount: 1000, currency: 'TRY', description: 'Sentetik', dueDate: new Date('2026-02-01'), accruesInterest: false } as never });
      expect(await outcomes(ratePaths(olagan))).toEqual(all(ratePaths(olagan), 'ÜRETİLDİ'));
    });

    it('kalem kaydı olmayan eski dosyada yan satır da aynı kurala uyar; işlemiş faiz satırı sorulmaz', async () => {
      const eski = async (type: string, extra: object = {}) => {
        const caseId = await seedCase({}, []);
        await prisma.due.create({ data: { caseId, type, amount: 777.43, currency: 'TRY', description: 'Sentetik', dueDate: new Date('2026-02-01'), ...extra } as never });
        return (await outcomes([ratePaths(caseId)[0]])).metin;
      };
      expect(await eski('CEZAI_SART')).toBe(BELIRLENMEDI);
      expect(await eski('CEZAI_SART', { accruesInterest: false })).toBe('ÜRETİLDİ');
      expect(await eski('CEZAI_SART', { interestType: 'YASAL' })).toBe(KOD);
      expect(await eski('INTEREST')).toBe('ÜRETİLDİ');
    });
  });

  describe('faiz istenmeyen dosya', () => {
    it.each<[string, Array<Record<string, unknown>>]>([
      ['asıl alacak faizsiz kayıtlı', [FAIZSIZ]],
      ['asıl alacak ve masraf faizsiz', [FAIZSIZ, { itemType: 'EXPENSE', ...FAIZSIZ }]],
      ['yalnız masraf kalemi var', [{ itemType: 'EXPENSE', ...FAIZSIZ }]],
    ])('%s: belge her biçimde çıkar ve faiz istemez', async (_ad, items) => {
      const caseId = await seedCase({}, items);
      for (const path of [...ratePaths(caseId), ...orderPaths(caseId)].filter(([ad]) => !ad.startsWith('UDF indir'))) { // .udf dosyası verilmez (D08-03)
        const iz = (await contentOf(path)).match(FAIZ_IZI)?.[0] ?? null;
        expect({ yol: path[0], iz }).toEqual({ yol: path[0], iz: null });
      }
      expect(await contentOf(ratePaths(caseId)[0])).toContain('tutarındaki alacağın icra gideri ve vek.ücr. ile tahsili talebidir. (Fazlaya dair talep hakkımız saklıdır)');
    });
  });

  describe('UYAP çıktıları', () => {
    const uyap = (caseId: string): Path[] => [['UYAP dışa aktarım', 'GET', `/uyap-export/download/${caseId}`], ['UYAP XML', 'GET', `/uyap/xml/case/${caseId}`], ['UYAP XML indir', 'GET', `/uyap/xml/case/${caseId}/download`]];

    it('faiz istenen dosya: tekil, toplu, indirme ve XML yolları durur; satırdaki oran da çıkmaz', async () => {
      // UYAP XML yolu kanuni faizde kaleme yazılmış oranı biçim gereği zaten reddeder; burada oranı olmayan kalemle ölçülür.
      const caseId = await seedCase({}, [{ ...FAIZLI, interestRate: null }]);
      const oranli = await seedCase({}, [FAIZLI]);
      for (const path of uyap(oranli)) expect((await call(path)).status).toBe(400);
      const saglam = await seedCase({}, [FAIZSIZ]);
      for (const path of uyap(caseId)) {
        const res = await call(path);
        expect({ yol: path[0], durum: res.status, neden: res.status === 400 && JSON.stringify(json(res)).includes('oranı büronun oran tablosunda doğrulanmış olarak yok') }).toEqual({ yol: path[0], durum: 400, neden: true });
      }
      const tekil = (await post('/uyap-export/single', { caseId })).body;
      expect({ success: tekil.success, xml: tekil.xml, neden: JSON.stringify(tekil.errors).includes('oranı büronun oran tablosunda doğrulanmış olarak yok') }).toEqual({ success: false, xml: undefined, neden: true });
      const toplu = (await post('/uyap-export/batch', { caseIds: [saglam, caseId] })).body;
      expect({ success: toplu.success, xml: toplu.xml }).toEqual({ success: false, xml: undefined });
      expect((await post('/uyap-export/batch/download', { caseIds: [saglam, caseId] })).status).toBe(400);
      expect(await prisma.auditLog.count({ where: { tenantId, entityId: caseId } })).toBe(0);
    });

    it('faiz istenmeyen dosya: kendi engeli yoktur, UYAP verisi faiz taşımaz; dosya yine verilmez', async () => {
      const caseId = await seedCase({}, [FAIZSIZ]);
      expect(await outcomes(uyap(caseId))).toEqual(all(uyap(caseId), KAPI));
      for (const icerik of [await aktarimMetni(app, caseId, tenantId, adminId), await eTakipXml(app, caseId, tenantId, adminId)]) expect(icerik).not.toMatch(/faizOrani|faizTuru|<faiz|Faiz/);
      expect((await post('/uyap-export/batch', { caseIds: [caseId] })).body).toMatchObject({ success: false, caseCount: 0, code: KAPI, errors: [KAPI_ILETISI] });
    });
  });

  describe('dosyasız taslak (istemci gövdesi)', () => {
    const PATHS = ['', '/preview', '/download', '/pdf', '/word', '/udf', '/xml'].map((p): Path => [p || 'metin', 'POST', `/template-engine/takip-talebi${p}`]);
    const draft = (interestInfo: object, caseType = 'ILAMSIZ', subCategory = 'GENEL') => ({
      fileNumber: 'TASLAK', filingDate: '2026-02-01', executionOffice: { name: 'Sentetik İcra Dairesi', city: 'İstanbul' },
      creditors: [{ type: 'COMPANY', name: 'Sentetik Alacaklı A.Ş.', address: 'Sentetik Adres' }], lawyers: [],
      debtors: [{ type: 'COMPANY', name: 'Sentetik Borçlu Ltd.', address: 'Sentetik Adres' }],
      claimItems: [{ type: 'PRINCIPAL', description: 'Asıl alacak', amount: 100, currency: 'TRY' }],
      totals: { principal: 100, interest: 0, fees: 0, total: 100, currency: 'TRY' },
      interestInfo, caseType, subCategory, executionPath: 'HACIZ',
    });
    const codes = async (body: object) => {
      const out: Record<string, unknown> = {};
      for (const [name, , path] of PATHS) {
        const res = await post(path, body).responseType('blob');
        out[name] = res.status === 400 ? json(res).code ?? json(res).message : res.status;
      }
      return out;
    };
    const FAIZ = { type: 'YASAL', rate: 24, description: 'YILLIK %24,00 (YASAL) değişen oranlarda', variableRate: true };

    it('ekranın gönderdiği oran kaynak sayılmaz; hiçbir biçim üretilmez', async () => {
      expect(await codes(draft(FAIZ))).toEqual(all(PATHS, KOD));
      expect(await codes(draft({ type: 'YASAL', description: 'değişen oranlarda', variableRate: true }))).toEqual(all(PATHS, KOD));
      expect(await codes(draft({ ...FAIZ, demanded: true }))).toEqual(all(PATHS, KOD));
    });

    it('faiz istenmediği açıkça bildirilen taslak üretilir; gövdedeki oran yine basılmaz', async () => {
      for (const [name, , path] of PATHS) {
        const res = await post(path, draft({ ...FAIZ, demanded: false })).responseType('blob');
        const body = res.body as Buffer;
        const text = body.subarray(0, 4).toString() === '%PDF' ? extractPdfText(body).text : body.subarray(0, 2).toString() === 'PK' ? new AdmZip(body).getEntry('word/document.xml')!.getData().toString('utf8') : body.toString('utf8');
        expect({ name, durum: res.status, iz: text.match(FAIZ_IZI)?.[0] ?? null }).toEqual({ name, durum: 201, iz: null });
      }
    });
  });
});

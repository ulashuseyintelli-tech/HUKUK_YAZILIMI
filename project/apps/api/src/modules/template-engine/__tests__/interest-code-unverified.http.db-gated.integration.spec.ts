jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));
// Oran kapısı (soru 6-A) bugün faiz isteyen belgeyi zaten durdurur; burada oran doğrulanmış sayılıp yalnız KOD kapısı ölçülür.
import { KAPI } from '../../uyap/__tests__/uyap-ic-veri';
import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException, ValidationPipe } from '@nestjs/common';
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
import { DocumentModule } from '../../document/document.module';
import { ErrorLogModule } from '../../error-log/error-log.module';
import { MetricsRegistryModule } from '../../metrics-registry/metrics-registry.module';
import { PdfModule } from '../../pdf/pdf.module';
import { UyapExportModule } from '../../uyap-export/uyap-export.module';
import { UyapModule } from '../../uyap/uyap.module';
import { TemplateEngineModule } from '../template-engine.module';
import { sentetikOranSatirlari, sentetikOranSil } from '../../../../test/sentetik-oran-satirlari';

/** Owner kararı 27.12.2026, soru 22-A: ticari ve temerrüt faizinin UYAP kodu doğrulanana kadar iki çıktı da durur. */
const TEST_DB_URL = resolveTestDatabaseUrl();
const describeDb = TEST_DB_URL ? describe : describe.skip;
const KOD = 'FAIZ_KODU_DOGRULANMADI';
/** Hesap motorunun tanımadığı ya da avukatın seçmediği tür: oran aranamaz, belge bu nedenle durur. */
const TUR_YOK = 'INTEREST_RATE_UNAVAILABLE';
type Path = [name: string, method: 'GET' | 'POST', path: string];

describeDb('22-A — ticari / temerrüt faizi kodu doğrulanmadan çıktı yok (HTTP + DB)', () => {
  jest.setTimeout(300_000);
  let prisma: PrismaClient;
  let app: INestApplication;
  let adminId: string;
  let clientId: string;
  let debtorId: string;
  let sequence = 0;
  const suffix = randomUUID().slice(0, 8);
  const tenantId = `test-ci-faizkod-${suffix}`;

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await prisma.tenant.create({ data: { id: tenantId, name: 'CI FAIZKOD', slug: tenantId } });
    await sentetikOranSatirlari(prisma, tenantId, { LEGAL_3095: 24, COMMERCIAL_AVANS_3095_2_2: 40, TTK_1530: 41 }); // belge, takip gününün doğrulanmış oranı olmadan üretilmez (soru 6-A)
    adminId = (await prisma.user.create({ data: { tenantId, email: `faizkod-${suffix}@example.test`, name: 'Sentetik', surname: 'Yönetici', role: 'ADMIN' } })).id;
    clientId = (await prisma.client.create({ data: { tenantId, type: 'COMPANY', companyName: 'Sentetik Alacaklı A.Ş.', displayName: 'Sentetik Alacaklı A.Ş.', vkn: '1234567890' } as never })).id;
    debtorId = (await prisma.debtor.create({ data: { tenantId, type: 'COMPANY', name: 'Sentetik Borçlu Ltd.' } as never })).id;
    const identity: CanActivate = {
      async canActivate(context: ExecutionContext) {
        const req = context.switchToHttp().getRequest();
        req.user = await prisma.user.findUnique({ where: { id: adminId }, include: { tenant: true } });
        if (!req.user) throw new UnauthorizedException();
        return true;
      },
    };
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }), StorageModule, ErrorLogModule, MetricsRegistryModule,
        CaseModule, TemplateEngineModule, PdfModule, UyapExportModule, UyapModule, DocumentModule,
      ],
    }).overrideGuard(JwtAuthGuard).useValue(identity).overrideGuard(AuthGuard('jwt')).useValue(identity).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
    await prisma.auditLog.deleteMany({ where: { tenantId } }).catch(() => undefined);
    await sentetikOranSil(prisma, [tenantId]);
    await prisma.tenant.deleteMany({ where: { id: tenantId } }).catch(() => undefined);
    await prisma.$disconnect();
  });

  const GUN = new Date('2026-02-01');
  type Kalem = Record<string, unknown>;
  async function seedCase(data: Record<string, unknown>, items: Kalem[], instrument?: string): Promise<string> {
    const { id: caseId } = await prisma.case.create({
      data: {
        tenantId, fileNumber: `FKD-${suffix}-${++sequence}`, type: 'GENERAL_EXECUTION', proceedingType: 'GENERAL_EXECUTION', currency: 'TRY', clientId,
        startDate: GUN, caseDate: GUN, interestType: 'YASAL', metadata: { interestTypeSource: 'REQUEST_EXPLICIT' }, ...data,
      } as never,
    });
    await prisma.caseClient.create({ data: { caseId, clientId } });
    await prisma.caseDebtor.create({ data: { caseId, debtorId } });
    for (const { itemType = 'PRINCIPAL', amount = 777.43, interestType = null, interestTypeCode = null } of items) {
      const faiz = interestType || interestTypeCode ? { interestType, interestTypeCode, interestRate: interestType ? 24 : null, interestStartDate: GUN } : {};
      const faizsiz = { interestAccrualStatus: 'NO_INTEREST', noInterestReason: 'Sentetik gerekçe', noInterestConfirmedById: 'sentetik-onay', noInterestConfirmedAt: GUN };
      const due = await prisma.due.create({ data: { caseId, type: itemType, amount, currency: 'TRY', description: 'Sentetik kalem', dueDate: GUN, ...faiz } as never });
      await prisma.claimItem.create({
        data: {
          tenantId, caseId, itemType, originalAmount: amount, demandedAmount: amount, amount, currency: 'TRY', description: 'Sentetik kalem', status: 'ACTIVE',
          metadata: { dueSync: { sourceDueId: due.id } }, ...(interestType || interestTypeCode ? { interestAccrualStatus: 'ACCRUES' } : faizsiz), interestTypeCode, ...faiz,
        } as never,
      });
    }
    if (instrument) await prisma.caseInstrument.create({ data: { tenantId, caseId, instrumentType: instrument, serialNo: 'SNT-1', issueDate: new Date('2026-01-05'), amount: 777.43, currency: 'TRY' } as never });
    return caseId;
  }

  const send = ([, method, path]: Path, body: object = {}) =>
    (method === 'GET' ? request(app.getHttpServer()).get(path) : request(app.getHttpServer()).post(path).send(body)).responseType('blob');
  const json = (res: { body: unknown }) => JSON.parse((res.body as Buffer).toString('utf8')) as Record<string, any>;

  const talepYollari = (id: string): Path[] => [
    ['metin', 'GET', `/template-engine/takip-talebi/case/${id}`],
    ['PDF', 'GET', `/template-engine/case/${id}/pdf?type=takip-talebi`],
    ['Word', 'GET', `/template-engine/case/${id}/word?type=takip-talebi`],
    ['UDF', 'GET', `/template-engine/case/${id}/udf?type=takip-talebi`],
    ['UDF indir', 'GET', `/template-engine/case/${id}/udf/download?type=takip-talebi`],
    ['XML', 'GET', `/template-engine/case/${id}/xml?type=takip-talebi`],
    ['merkezi DOCX', 'POST', `/template-engine/cases/${id}/documents/docx?type=takip-talebi`],
    ['merkezi PDF', 'POST', `/template-engine/cases/${id}/documents/pdf?type=takip-talebi`],
    ['merkezi XML', 'POST', `/template-engine/cases/${id}/documents/xml?type=takip-talebi`],
    ['eski PDF ucu', 'GET', `/pdf/takip-talebi/${id}`],
    ['ödeme emri XML', 'GET', `/template-engine/case/${id}/xml?type=odeme-emri`],
  ];
  const emirYollari = (id: string): Path[] => [['ödeme emri metin', 'GET', `/template-engine/odeme-emri/case/${id}`], ['ödeme emri PDF', 'GET', `/template-engine/case/${id}/pdf?type=odeme-emri`]];

  async function sonuc(paths: Path[]) {
    const out: Record<string, unknown> = {};
    for (const path of paths) {
      const res = await send(path);
      out[path[0]] = res.status === 400 ? json(res).code : res.status < 300 ? 'ÜRETİLDİ' : res.status;
    }
    return out;
  }
  const hepsi = (paths: Path[], value: unknown) => Object.fromEntries(paths.map(([name]) => [name, value]));

  const FAIZLI = (interestType: string, interestTypeCode?: string): Kalem => ({ interestType, interestTypeCode });
  it.each<[string, Record<string, unknown>, Kalem[], string | undefined, string, string?]>([
    ['açıkça seçilmiş ticari faiz', { interestType: 'TICARI' }, [FAIZLI('TICARI', 'COMMERCIAL_AVANS_3095_2_2')], undefined, 'ticari faiz'],
    ['açıkça seçilmiş temerrüt faizi', { interestType: 'TEMERRUT' }, [FAIZLI('TEMERRUT')], undefined, 'temerrüt faizi', TUR_YOK],
    ['yalnız yan alacakta ticari faiz', {}, [{}, { itemType: 'OTHER', amount: 61.17, interestType: 'TICARI' }], undefined, 'ticari faiz'],
    ['kalemde yalnız ayrıntılı kod (TTK m. 1530)', {}, [{ interestTypeCode: 'TTK_1530' }], undefined, 'temerrüt faizi'],
    ['kambiyo senedi: oran yazmayan metin dahil', { type: 'BOND', proceedingType: 'CAMBIO' }, [FAIZLI('TICARI')], 'SENET', 'ticari faiz'],
  ])('%s: takip talebi de UYAP dosyası da hiçbir yoldan çıkmaz', async (_ad, data, items, instrument, ad, kod = KOD) => {
    const id = await seedCase(data, items, instrument);
    expect(await sonuc(talepYollari(id))).toEqual(hepsi(talepYollari(id), kod));
    if (kod === KOD) {
      const { message } = json(await send(talepYollari(id)[0]));
      expect(message).toContain(`${ad} isteniyor`);
      // Avans ve TTK 1530 kodu resmî listede doğrulandı; durdurma owner onayını bekler, yeni kod dosyası beklenmez
      expect(message).toContain('UYAP kodu resmî listede doğrulandı; ancak kodun kullanılması henüz onaylanmadığı için');
      expect(message).not.toContain('yüklendiğinde');
    }

    const uyap: Path[] = [['indir', 'GET', `/uyap-export/download/${id}`], ['XML', 'GET', `/uyap/xml/case/${id}`], ['XML indir', 'GET', `/uyap/xml/case/${id}/download`], ['eski XML', 'GET', `/documents/case/${id}/uyap-xml`]];
    for (const path of uyap) expect({ yol: path[0], durum: (await send(path)).status }).toEqual({ yol: path[0], durum: 400 });
    for (const [yol, body] of [['/uyap-export/single', { caseId: id }], ['/uyap-export/batch', { caseIds: [id] }]] as const) {
      const res = json(await send(['', 'POST', yol], body));
      expect({ yol, success: res.success, xml: res.xml, neden: JSON.stringify(res.errors).includes(`${ad} isteniyor`) }).toEqual({ yol, success: false, xml: undefined, neden: true });
    }
    expect((await send(['', 'POST', '/uyap-export/batch/download'], { caseIds: [id] })).status).toBe(400);

    // Kod kapısı ödeme emri metnini durdurmaz (22-A takip talebi ve UYAP dosyası içindir); karma dosyanın cümlesi onay bekler; oranı aranamayan tür durdurur. Kimlik erişim izi oluşmaz
    expect(await sonuc(emirYollari(id))).toEqual(hepsi(emirYollari(id), kod !== KOD ? kod : _ad.startsWith('yalnız yan alacakta') ? 'KARMA_FAIZ_METNI_ONAY_BEKLIYOR' : 'ÜRETİLDİ'));
    expect(await prisma.documentArtifact.count({ where: { caseId: id } })).toBe(0);
  });

  it('kodu gerçekten doğrulanmamış tür (sabit oranlı ticari) kendi nedenini söyler', async () => {
    const { message } = json(await send(talepYollari(await seedCase({}, [{ interestType: 'SABIT', interestTypeCode: 'COMMERCIAL_FIXED' }]))[0]));
    expect(message).toContain('sabit oranlı ticari faiz isteniyor. Bu faizin UYAP kodu doğrulanmadığı için');
    expect(message).not.toMatch(/resmî listede doğrulandı|yüklendiğinde/);
  });

  // Tür tahmin edilmez: çek / senet dosyasında kimsenin seçmediği tür ne ticari ne kanuni sayılır
  it.each([['CHECK', 'CEK'], ['BOND', 'SENET']])('%s dosyasında faiz türünü kimse seçmemişse hiçbir belge çıkmaz', async (type, instrument) => {
    const id = await seedCase({ type, proceedingType: 'CAMBIO', metadata: {} }, [{}], instrument);
    await prisma.claimItem.updateMany({ where: { caseId: id }, data: { interestAccrualStatus: 'ACCRUES' } });
    expect(await sonuc(talepYollari(id))).toEqual(hepsi(talepYollari(id), TUR_YOK));
    for (const path of [`/uyap-export/download/${id}`, `/uyap/xml/case/${id}`]) expect((await send(['', 'GET', path])).status).toBe(400);
  });

  it('kanuni faizli ve faiz istenmeyen dosya bu kapıya takılmaz', async () => {
    for (const items of [[FAIZLI('YASAL')], [{}], [{}, { itemType: 'EXPENSE', amount: 61.17 }]]) {
      const id = await seedCase({ interestType: 'TICARI', ...(items[0].interestType ? { interestType: 'YASAL' } : {}) }, items);
      expect(await sonuc(talepYollari(id))).toEqual(hepsi(talepYollari(id), 'ÜRETİLDİ'));
      const uyap = await send(['', 'GET', `/uyap-export/download/${id}`]);
      expect({ durum: uyap.status, kod: json(uyap).code }).toEqual({ durum: 400, kod: KAPI }); // yalnız genel kapı kaldı
    }
  });

  it.each(['TICARI', 'TEMERRUT'])('dosyasız taslak (%s): hiçbir biçim üretilmez; kanuni faizli ve faizsiz taslak üretilir', async (type) => {
    const yollar = ['', '/preview', '/download', '/pdf', '/word', '/udf', '/xml'].map((p): Path => [p || 'metin', 'POST', `/template-engine/takip-talebi${p}`]);
    const taslak = (interestInfo: object) => ({
      fileNumber: 'TASLAK', filingDate: '2026-02-01', executionOffice: { name: 'Sentetik İcra Dairesi', city: 'İstanbul' },
      creditors: [{ type: 'COMPANY', name: 'Sentetik Alacaklı A.Ş.', address: 'Sentetik Adres' }], lawyers: [],
      debtors: [{ type: 'COMPANY', name: 'Sentetik Borçlu Ltd.', address: 'Sentetik Adres' }],
      claimItems: [{ type: 'PRINCIPAL', description: 'Asıl alacak', amount: 777.43, currency: 'TRY' }],
      totals: { principal: 777.43, interest: 0, fees: 0, total: 777.43, currency: 'TRY' },
      interestInfo: { description: '', variableRate: true, ...interestInfo }, caseType: 'ILAMSIZ', subCategory: 'GENEL', executionPath: 'HACIZ',
    });
    for (const yol of yollar) {
      const res = await send(yol, taslak({ type }));
      expect({ yol: yol[0], durum: res.status, kod: res.status === 400 ? json(res).code : null }).toEqual({ yol: yol[0], durum: 400, kod: type === 'TEMERRUT' ? TUR_YOK : KOD });
      expect((await send(yol, taslak({ type: 'YASAL' }))).status).toBe(201);
      expect((await send(yol, taslak({ type, demanded: false }))).status).toBe(201);
    }
  });
});

jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { aktarimMetni, eTakipXml, KAPI, KAPI_ILETISI } from '../../uyap/__tests__/uyap-ic-veri';
import { CanActivate, ExecutionContext, INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AuthGuard } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as AdmZip from 'adm-zip';
import * as request from 'supertest';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { StorageModule } from '../../../common/storage/storage.module';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { CaseModule } from '../../case/case.module';
import { ErrorLogModule } from '../../error-log/error-log.module';
import { MetricsRegistryModule } from '../../metrics-registry/metrics-registry.module';
import { UyapModule } from '../../uyap/uyap.module';
import { extractPdfText } from '../../template-engine/__tests__/pdf-text-extract';
import { UyapExportModule } from '../uyap-export.module';
import { grantClientFinance, revokeClientFinance } from '../../../../test/finance-access';
import { sentetikOranSatirlari, sentetikOranSil } from '../../../../test/sentetik-oran-satirlari';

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
    await sentetikOranSatirlari(prisma, tenantId); // belge, takip gününün doğrulanmış oranı olmadan üretilmez (soru 6-A)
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
    await sentetikOranSil(prisma, [tenantId]);
    await prisma.tenant.deleteMany({ where: { id: tenantId } }).catch(() => undefined);
    await prisma.$disconnect();
  });

  const get = (path: string) => request(app.getHttpServer()).get(path);
  const post = (path: string, body: object) => request(app.getHttpServer()).post(path).send(body);

  const TAKIP_TARIHI = new Date('2026-02-01');
  /** Takip talebinin yasal faizde yazdığı tarife oranı (ürün değeri; testte seçilmedi). */
  const TARIFE_ORANI = 24;
  type Kalem = { type?: string; amount?: number; currency?: string; interestType?: string | null; interestRate?: number | null; interestStartDate?: Date | null; description?: string; status?: string; isVirtual?: boolean; dueIndex?: number };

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
    const dueIds: string[] = [];
    for (const due of dues) {
      const { id } = await prisma.due.create({
        data: { caseId, type: 'PRINCIPAL', amount: 1000, currency: 'TRY', description: 'Sentetik alacak', dueDate: TAKIP_TARIHI, interestType: 'YASAL', interestRate: TARIFE_ORANI, interestStartDate: TAKIP_TARIHI, ...due } as never,
      });
      dueIds.push(id);
    }
    for (const { type, amount = 1000, currency = 'TRY', description = 'Sentetik alacak', status = 'ACTIVE', isVirtual = false, dueIndex, ...interest } of items) {
      const faiz = { interestType: 'YASAL', interestRate: null, interestStartDate: TAKIP_TARIHI, ...interest };
      await prisma.claimItem.create({
        data: {
          tenantId, caseId, itemType: type ?? 'PRINCIPAL', originalAmount: amount, demandedAmount: amount, amount, currency,
          description, status, isVirtual, dueDate: TAKIP_TARIHI, ...(dueIndex === undefined ? {} : { metadata: { dueSync: { sourceDueId: dueIds[dueIndex] } } }), interestAccrualStatus: faiz.interestType ? 'ACCRUES' : 'NO_INTEREST',
          ...(faiz.interestType ? faiz : {}),
        } as never,
      });
    }
    return caseId;
  }

  const paths = (caseId: string) => ({ indir: `/uyap-export/download/${caseId}`, xml: `/uyap/xml/case/${caseId}`, xmlIndir: `/uyap/xml/case/${caseId}/download` });

  /** Belge üretim izi; farkın kendi tespit kaydı (soru 23-A) belge izi değildir. */
  const belgeIzi = async (caseId: string) =>
    (await prisma.auditLog.findMany({ where: { tenantId, entityId: caseId }, select: { action: true } })).filter(({ action }) => action !== 'TAKIP_UYAP_FARKI_TESPIT').length;

  /** Dışa aktarımın bütün uçları durur ve neden söylenir. */
  async function expectExportStopped(caseId: string, fragments: string[]) {
    const has = (value: unknown) => fragments.filter((f) => !JSON.stringify(value ?? '').includes(f));
    const indir = await get(paths(caseId).indir);
    expect({ durum: indir.status, eksik: has(indir.body.message), ileti: has(indir.body.message).length ? indir.body.message : '' }).toEqual({ durum: 400, eksik: [], ileti: '' });
    const tekil = await post('/uyap-export/single', { caseId });
    expect({ success: tekil.body.success, xml: tekil.body.xml, eksik: has(tekil.body.errors) }).toEqual({ success: false, xml: undefined, eksik: [] });
    const dogrula = await get(`/uyap-export/validate/${caseId}`);
    expect({ isValid: dogrula.body.isValid, eksik: has(dogrula.body.errors) }).toEqual({ isValid: false, eksik: [] });
    const saglam = await seedCase({}, [{}]);
    const toplu = await post('/uyap-export/batch', { caseIds: [saglam, caseId] });
    expect({ success: toplu.body.success, xml: toplu.body.xml }).toEqual({ success: false, xml: undefined });
    expect((await post('/uyap-export/batch/download', { caseIds: [saglam, caseId] })).status).toBe(400);
    expect(await belgeIzi(caseId)).toBe(0);
  }

  /** Dosyanın kendi engeli yoktur: her uç yalnız genel kapıda durur. Yazılacak satırlar iç veriden okunur. */
  async function expectExported(caseId: string) {
    await expectOnlyGate(caseId);
    const indir = await get(paths(caseId).indir);
    expect({ durum: indir.status, kod: indir.body.code }).toEqual({ durum: 400, kod: KAPI });
    return aktarimMetni(app, caseId, tenantId, adminId);
  }

  async function expectOnlyGate(caseId: string) {
    expect((await get(`/uyap-export/validate/${caseId}`)).body).toMatchObject({ isValid: false, code: KAPI, errors: [KAPI_ILETISI], farklar: [] });
  }

  /** UYAP XML yolunun iki ucu da genel kapıda durur; içerik iç doğrulama verisinden okunur. */
  async function eTakip(caseId: string) {
    for (const path of [paths(caseId).xml, paths(caseId).xmlIndir]) {
      const res = await get(path);
      expect({ durum: res.status, kod: res.body.code }).toEqual({ durum: 400, kod: KAPI });
    }
    return eTakipXml(app, caseId, tenantId, adminId);
  }

  describe('temerrüt faizi (kod doğrulanana kadar)', () => {
    it('faizi yasal olan dosya dışa aktarılır', async () => {
      const caseId = await seedCase({}, [{}]);
      expect(await expectExported(caseId)).toContain('2026-02-01 tarihinden itibaren Adi Kanuni Faiz');
    });

    it('temerrüt faizli kalem: dışa aktarımın hiçbir ucu çıktı vermez, yasal faiz yazılmaz', async () => {
      const caseId = await seedCase({ interestType: 'TEMERRUT' }, [{ interestType: 'TEMERRUT' }], [{ interestType: 'TEMERRUT' }]);
      await expectExportStopped(caseId, ['Temerrüt faizi']);
      expect((await get(paths(caseId).xml)).status).toBe(400);
      expect((await get(paths(caseId).xmlIndir)).status).toBe(400);
    });

    it('başlangıç günü olmayan ya da yan kalemdeki temerrüt faizi de durdurur', async () => {
      await expectExportStopped(await seedCase({}, [{ interestType: 'TEMERRUT', interestStartDate: null }], [{ interestType: 'TEMERRUT', interestStartDate: null }]), ['Temerrüt faizi']);
      await expectExportStopped(await seedCase({}, [{}, { type: 'EXPENSE', amount: 50, interestType: 'TEMERRUT' }], [{}, { type: 'EXPENSE', amount: 50, interestType: 'TEMERRUT' }]), ['Temerrüt faizi']);
    });
  });

  it('"faiz işlemez" kaydında faiz bilgisi de yazılıysa dışa aktarımın hiçbir ucu faizsiz çıktı vermez, çelişki söylenir', async () => {
    const eski = await seedCase({}, [{}], []);
    await prisma.due.updateMany({ where: { caseId: eski }, data: { accruesInterest: false } });
    await expectExportStopped(eski, ['kayıtlı ama faiz türü, faiz oranı ve faiz başlangıç günü da yazılı']);

    const kalem = await seedCase({}, [], [{ description: 'Çelişkili alacak' }]);
    await prisma.claimItem.updateMany({ where: { caseId: kalem }, data: { interestAccrualStatus: 'NO_INTEREST' } });
    await expectExportStopped(kalem, ['Çelişkili alacak', 'kayıtlı ama faiz türü ve faiz başlangıç günü da yazılı']);
    await expect(aktarimMetni(app, kalem, tenantId, adminId)).rejects.toMatchObject({ response: { message: expect.stringContaining('"faiz işlemez" kayıtlı') } });
  });

  describe('takip talebi ile UYAP dosyası arasında faiz farkı (S19)', () => {
    const YAN = { type: 'EXPENSE', amount: 50, interestType: null, interestRate: null, interestStartDate: null };

    it('tür, oran, başlangıç günü, para birimi ve tutar aynıysa dışa aktarım çıktı verir', async () => {
      const caseId = await seedCase({}, [{}]);
      await expectExported(caseId);
    });

    it('yanında faizsiz kalem varsa takip talebi ayrı cümle onayını beklediğinden dışa aktarım da bekler (53-A)', async () => {
      const caseId = await seedCase({}, [{}, YAN], [{}, YAN]);
      await expectExportStopped(caseId, ['faiz istenen ve istenmeyen alacak kalemleri birlikte var']);
    });

    it('faiz istenmeyen dosyada UYAP XML yolu da çıktı verir', async () => {
      const caseId = await seedCase({}, [YAN], [YAN]);
      await expectExported(caseId);
      expect(await eTakip(caseId)).not.toMatch(/faiz/i);
    });

    it('soru 6-A: asıl alacağı faizsiz işaretli dosyada iki belge de faiz istemez; UYAP XML çıkar', async () => {
      const caseId = await seedCase({}, [{ interestType: null, interestRate: null, interestStartDate: null }], [{ interestType: null }]);
      expect(await eTakip(caseId)).not.toMatch(/faiz/i);
    });

    it('oran satıra yazılmamışsa iki taraf da takip gününün doğrulanmış oranını okur: fark yoktur (GO-06H, 1)', async () => {
      const caseId = await seedCase({}, [{ interestRate: null }]);
      await expectExported(caseId);
      await eTakip(caseId);
    });

    it('kaleme tablodakinden farklı oran yazılmışsa hiçbir uç çıktı vermez; iki değer ve avukat kararı gereği söylenir', async () => {
      const caseId = await seedCase({}, [{ interestRate: 25 }], [{ interestRate: 25 }]);
      const parcalar = ['faiz oranı (takip talebi: yıllık %24; UYAP dosyası: yıllık %25)', 'avukat karar'];
      await expectExportStopped(caseId, parcalar);
      for (const path of [paths(caseId).xml, paths(caseId).xmlIndir]) {
        const res = await get(path);
        // Değişken faizde kaleme yazılmış oran bu biçimde karşılaştırmadan önce kendi nedeniyle durur
        expect({ status: res.status, error: res.body.error }).toEqual({ status: 400, error: 'UYAP_NUMERIC_INTEREST_PROJECTION_FAILED' });
      }
    });

    // Toplamı tutmayan eski satır alan alan karşılaştırılmadan durur; hangi satırın eksik olduğu tahmin edilmez
    it.each<[string, Kalem[], string[], string[]]>([
      ['faiz oranı', [{ interestRate: 1 }], ['faiz oranı'], ['faiz oranı']],
      ['tutar', [{ amount: 900 }], ['toplamı uyuşmuyor'], []],
      ['yan kalemde faiz', [{}, { type: 'EXPENSE', amount: 50 }], ['toplamı uyuşmuyor'], []], // masraf takip talebinde hiç yok (soru 23-A)
    ])('%s farkı: bütün uçlar durur, nedeni söylenir', async (_ad, dues, ileti, alanlar) => {
      const caseId = await seedCase({}, dues);
      await expectExportStopped(caseId, ileti);
      const farklar = (await get(`/uyap-export/validate/${caseId}`)).body.farklar as Array<{ alan: string }>;
      expect(farklar.map((f) => f.alan)).toEqual(alanlar);
    });

    it.each<[string, Kalem]>([
      ['faiz türü', { interestType: 'AVANS' }],
      ['başlangıç günü', { interestStartDate: new Date('2026-01-10') }],
      ['başlangıç günü kayıtlı değil', { interestStartDate: null }],
      ['faiz bilgisi yok', { interestType: null, interestRate: null, interestStartDate: null }],
    ])('eski alacak satırında %s farklıysa UYAP dosyası da takip talebi gibi kalemi yazar; eski satırın faizi çıkmaz', async (_ad, due) => {
      const content = await expectExported(await seedCase({}, [due], [{ interestRate: TARIFE_ORANI }]));
      expect(content.match(/tarihinden itibaren/g)).toHaveLength(1);
      expect(content).toContain('2026-02-01 tarihinden itibaren Adi Kanuni Faiz');
    });

    it('UYAP kodu doğrulanmamış tür (sabit oranlı): bütün uçlar durur (soru 22-A)', async () => {
      const sabit = { interestType: 'SABIT', interestRate: 40 };
      await expectExportStopped(await seedCase({ interestType: 'SABIT' }, [sabit], [sabit]), ['UYAP kodu doğrulanmadığı']);
    });

    it('tutar da faiz de farklıysa eşleme tahmin edilmez: toplam uyuşmazlığı söylenir, bütün uçlar durur', async () => {
      const caseId = await seedCase({}, [{ interestType: 'AVANS', interestStartDate: new Date('2026-01-10'), amount: 900 }]);
      await expectExportStopped(caseId, ['toplamı uyuşmuyor']);
    });

    it.each<[string, Record<string, unknown>, Kalem[], string, string]>([
      // İki belge de kalemin kendi gününü yazar: fark yoktur; takipten önceki günün dayanağı seçilmediği için ikisi de durur
      ['başlangıç günü eski satırdan farklı ve dayanaksız', {}, [{ interestStartDate: new Date('2026-01-10') }], '10.01.2026', 'FAIZ_BASLANGICI_DAYANAKSIZ'],
      // Karma dosyada talep de masrafa faiz yazar (soru 53-A): kalemlerden kurulan XML'de yan kalem aynıdır; fark dışa aktarım satırlarından söylenir
      ['yan kalemde faiz', {}, [{}, { type: 'EXPENSE', amount: 50 }], 'yan kalem faizi', 'TAKIP_UYAP_FARKI'],
      // Kalemde tür yazılıysa iki belge de kalemi esas alır; kaleme tablodakinden başka oran yazılmışsa o farktır
      ['dosya türü avans, kalem yasal ama başka oranlı', { interestType: 'AVANS' }, [{ interestRate: 25 }], '', 'UYAP_NUMERIC_INTEREST_PROJECTION_FAILED'],
    ])('UYAP XML yolu — %s farkı: önizleme ve indirme durur', async (_ad, data, items, alan, code) => {
      const caseId = await seedCase(data, [{}], items);
      for (const path of [paths(caseId).xml, paths(caseId).xmlIndir]) {
        const res = await get(path);
        expect({ status: res.status, code: res.body.code ?? res.body.error, alan: String(res.body.message).includes(alan) }).toEqual({ status: 400, code, alan: true });
      }
      expect(await belgeIzi(caseId)).toBe(0);
    });
  });

  /** Owner talimatı 27.12.2026: "Faiz talebi hiçbir koşulda sessizce düşmeyecek." Dosyadan takip talebi / UYAP çıktısı veren bütün uçlar. */
  describe('faiz isteyen dosyada hiçbir çıktı yolu faizi sessizce düşürmez', () => {
    const FAIZSIZ = { interestType: null, interestRate: null, interestStartDate: null };
    const uclar = (id: string): Array<[string, () => request.Test]> => [
      ['takip talebi metni', () => get(`/template-engine/takip-talebi/case/${id}`)],
      ['PDF', () => get(`/template-engine/case/${id}/pdf?type=takip-talebi`)],
      ['Word', () => get(`/template-engine/case/${id}/word?type=takip-talebi`)],
      ['UDF', () => get(`/template-engine/case/${id}/udf?type=takip-talebi`)],
      ['UDF indirme', () => get(`/template-engine/case/${id}/udf/download?type=takip-talebi`)],
      ['XML', () => get(`/template-engine/case/${id}/xml?type=takip-talebi`)],
      ['UYAP XML', () => get(paths(id).xml)],
      ['UYAP XML indirme', () => get(paths(id).xmlIndir)],
      ['dışa aktarım indirme', () => get(paths(id).indir)],
      ['dışa aktarım toplu indirme', () => post('/uyap-export/batch/download', { caseIds: [id] })],
    ];
    const CEZAI_SART: [Kalem[], Kalem[]] = [[{ ...FAIZSIZ }, { type: 'CEZAI_SART', amount: 300 }], [{ ...FAIZSIZ, dueIndex: 0 }, { type: 'CONTRACTUAL_PENALTY', amount: 300, dueIndex: 1 }]];

    // Hesap duruyorsa asıl nedeni yalnız müvekkilin mali bilgisini görebilen kişi okur (soru 61-A)
    beforeAll(() => grantClientFinance(prisma, tenantId, adminId, clientId));
    afterAll(() => revokeClientFinance(prisma, tenantId, adminId));

    it('mali izni olmayan kişiye UYAP XML yine çıkmaz; neden yerine tarafsız cümle yazılır (soru 61-A)', async () => {
      const caseId = await seedCase({}, ...CEZAI_SART);
      await revokeClientFinance(prisma, tenantId, adminId);
      try {
        for (const path of [paths(caseId).xml, paths(caseId).xmlIndir]) {
          const res = await get(path);
          expect([res.status, res.body.code, res.body.message]).toEqual([400, 'INTEREST_RATE_UNAVAILABLE', 'Belge üretilmedi: Dosyanın tutar hesabı tamamlanamadı. Ayrıntı için dosyanın hesap özetine bakın.']);
        }
      } finally {
        await grantClientFinance(prisma, tenantId, adminId, clientId);
      }
    });

    it.each<[string, Kalem[], Kalem[]]>([
      ['faizsiz asıl alacağın yanında faiz işleyen cezai şart', ...CEZAI_SART],
      ['başlangıç günü yazılmamış faizli asıl alacak', [{ interestStartDate: null }], [{ interestStartDate: null, dueIndex: 0 }]],
      ['kalem kaydı olmayan faizli nafaka satırı', [{ ...FAIZSIZ }, { type: 'NAFAKA', amount: 400 }], [{ ...FAIZSIZ, dueIndex: 0 }]],
    ])('%s', async (_ad, dues, items) => {
      const caseId = await seedCase({}, dues, items);
      const sonuc: Record<string, string> = {};
      for (const [ad, iste] of uclar(caseId)) {
        const res = await iste().responseType('blob');
        const body = res.body as Buffer;
        const text = body.subarray(0, 4).toString() === '%PDF' ? extractPdfText(body).text
          : body.subarray(0, 2).toString() === 'PK' ? new AdmZip(body).getEntry('word/document.xml')!.getData().toString('utf8') : body.toString('utf8');
        // Ya neden söylenerek durur ya da faiz isteği belgede yazılıdır; faizsiz 200 yoktur. Mali izni olmayan kişi hesap engelinde tek tarafsız cümleyi görür (soru 61-A).
        sonuc[ad] = res.status === 400 && /faiz|nafaka|Belge üretilmedi: Dosyanın tutar hesabı tamamlanamadı/i.test(text) ? 'uygun' : res.status === 200 && /işleyecek|"interestInfo"[\s\S]*"rate":\s*24|<InterestInfo>[\s\S]*24/.test(text) ? 'uygun' : `${res.status} ${text.slice(0, 160)}`;
      }
      expect(sonuc).toEqual(Object.fromEntries(uclar(caseId).map(([ad]) => [ad, 'uygun'])));
    });

    it('kalem kaydı olmayan faizli nafaka satırı: neden ve yapılacak iş söylenir; faizsiz satır fark olarak durdurur (23-A)', async () => {
      const faizli = await seedCase({}, [{ type: 'NAFAKA', amount: 400 }], [{ ...FAIZSIZ }]);
      for (const path of [`/template-engine/takip-talebi/case/${faizli}`, paths(faizli).xml]) {
        const res = await get(path);
        expect([res.status, res.body.code]).toEqual([400, 'FAIZLI_SATIR_BELGEYE_GIRMIYOR']);
      }
      const faizsiz = await seedCase({}, [{ type: 'NAFAKA', amount: 400, ...FAIZSIZ }], [{ ...FAIZSIZ }]);
      const res = await get(`/template-engine/takip-talebi/case/${faizsiz}`);
      expect([res.status, res.body.code]).toEqual([400, 'TAKIP_UYAP_FARKI']); // satır yalnız UYAP dosyasına girer
    });
  });

  describe('iptal / feragat edilmiş ve sanal kalem UYAP çıktısına girmez', () => {
    const FAIZSIZ = { interestType: null, interestRate: null, interestStartDate: null };
    const asil = (extra: Kalem = {}): Kalem => ({ ...FAIZSIZ, description: 'ETKIN-ASIL', ...extra });
    const elenen = (extra: Kalem = {}): Kalem => ({ ...FAIZSIZ, type: 'EXPENSE', amount: 250, description: 'ELENEN-KALEM', status: 'CANCELLED', ...extra });
    const xmlYollari = (caseId: string) => [paths(caseId).xml, paths(caseId).xmlIndir];
    const govde = async (path: string) => {
      const res = await get(path).responseType('blob');
      return { status: res.status, text: (res.body as Buffer).toString('utf8') };
    };

    it.each<[string, Kalem]>([
      ['iptal edilmiş masraf', elenen()],
      ['feragat edilmiş masraf', elenen({ status: 'WAIVED' })],
      ['sanal masraf', elenen({ status: 'ACTIVE', isVirtual: true })],
      ['iptal edilmiş asıl alacak: tutar farkı sayılmaz', elenen({ type: 'PRINCIPAL', amount: 400 })],
      ['iptal edilmiş faizli kalem: faiz isteği sayılmaz', elenen({ interestType: 'AVANS', interestStartDate: TAKIP_TARIHI })],
    ])('UYAP XML — %s: yalnız etkin kalem yazılır', async (_ad, kalem) => {
      const caseId = await seedCase({}, [], [asil(), kalem]);
      const text = await eTakip(caseId);
      expect({ asil: text.includes('ETKIN-ASIL'), elenen: text.includes('ELENEN-KALEM'), kalem: (text.match(/<alacakKalemi[\s>]/g) ?? []).length }).toEqual({ asil: true, elenen: false, kalem: 1 });
    });

    it('UYAP XML — tahsil edilmiş kalem talebin parçası olarak kalır', async () => {
      const caseId = await seedCase({}, [], [asil(), elenen({ status: 'COLLECTED' })]);
      expect(await eTakip(caseId)).toContain('ELENEN-KALEM');
    });

    it('UYAP XML — bütün kalemler iptalse dosyadaki eski tutara düşülmez, çıktı verilmez', async () => {
      const caseId = await seedCase({ principalAmount: 1234 }, [], [asil({ status: 'CANCELLED' }), elenen()]);
      for (const path of xmlYollari(caseId)) {
        const { status, text } = await govde(path);
        expect({ status, kod: text.includes('UYAP_ETKIN_ALACAK_YOK'), tutar: text.includes('1234') }).toEqual({ status: 400, kod: true, tutar: false });
      }
      expect(await belgeIzi(caseId)).toBe(0);
    });

    it('dışa aktarım — tekil, toplu ve doğrulama: iptal edilmiş kalemin satırı yazılmaz', async () => {
      const due = (d: Kalem) => ({ ...FAIZSIZ, ...d });
      const caseId = await seedCase({}, [due({}), due({ type: 'EXPENSE', amount: 250.55 })], [asil({ dueIndex: 0 }), elenen({ amount: 250.55, dueIndex: 1 })]);
      expect(await expectExported(caseId)).not.toMatch(/250[.,]55/);
      const toplu = (await post('/uyap-export/batch', { caseIds: [caseId] })).body;
      expect({ success: toplu.success, xml: toplu.xml, errors: toplu.errors }).toEqual({ success: false, xml: undefined, errors: [KAPI_ILETISI] });
    });

    it('dışa aktarım — bütün kalemler iptalse kalemsiz dosya üretilmez', async () => {
      const caseId = await seedCase({ principalAmount: 1234 }, [{ ...FAIZSIZ }], [asil({ status: 'CANCELLED', dueIndex: 0 })]);
      await expectExportStopped(caseId, ['etkin alacak kalemi yok']);
    });

    it('takip talebi UDF ve XML biçimleri iptal edilmiş kalemi yazmaz', async () => {
      const caseId = await seedCase({}, [], [asil(), elenen()]);
      for (const path of [`/template-engine/case/${caseId}/udf?type=takip-talebi`, `/template-engine/case/${caseId}/xml?type=takip-talebi`]) {
        const { status, text } = await govde(path);
        expect({ status, asil: text.includes('ETKIN-ASIL'), elenen: text.includes('ELENEN-KALEM') }).toEqual({ status: 200, asil: true, elenen: false });
      }
    });
  });
});

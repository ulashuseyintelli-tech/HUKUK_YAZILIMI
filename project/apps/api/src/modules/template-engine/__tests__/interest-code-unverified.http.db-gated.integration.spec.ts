jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));
// Oranlar sentetik ve doğrulanmıştır; burada yalnız KOD kapısı ölçülür.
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
import { DEGISKEN_METINLER, SABIT_METINLER, metinOnayiniGeriAl, metinOnayla } from '../../../../test/belge-metni-onayi';
import { sentetikOranSatirlari, sentetikOranSil } from '../../../../test/sentetik-oran-satirlari';

/**
 * Owner kararı 27.12.2026, soru 22-A: kodu doğrulanmamış faizde iki çıktı da durur. Koşul (güncel resmî kod dosyası) avans ve
 * TTK 1530 için gerçekleşti (paket 11.12.2026); temerrüt, sabit oran, sözleşme, mevduat ve kredi kartı durmaya devam eder.
 */
const TEST_DB_URL = resolveTestDatabaseUrl();
const describeDb = TEST_DB_URL ? describe : describe.skip;
const KOD = 'FAIZ_KODU_DOGRULANMADI';
/** Hesap motorunun tanımadığı ya da avukatın seçmediği tür: oran aranamaz, belge bu nedenle durur. */
const TUR_YOK = 'INTEREST_RATE_UNAVAILABLE';
type Path = [name: string, method: 'GET' | 'POST', path: string];

describeDb('22-A / 10-B — kodu doğrulanmamış faizde UYAP dosyası yok, Word ve PDF var; avans ve TTK 1530 kod nedeniyle durmaz (HTTP + DB)', () => {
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
    await metinOnayla(prisma, tenantId, adminId, ...SABIT_METINLER); // resmî ihtar ve işlemiş faiz metni onaylı büro; onaysız hâli belge-metni-onayi testinde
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
  /** Kartın faiz türü ilk asıl alacağın türüyle uyumludur; çelişen kart belgeyi durdurur (soru 28-A). */
  const KART: Record<string, string> = { TICARI: 'TICARI', SABIT: 'SABIT', COMMERCIAL_AVANS_3095_2_2: 'TICARI', TTK_1530: 'TICARI', COMMERCIAL_FIXED: 'SABIT', CONTRACTUAL: 'SABIT' };
  async function seedCase(data: Record<string, unknown>, items: Kalem[], instrument?: string): Promise<string> {
    const { id: caseId } = await prisma.case.create({
      data: {
        tenantId, fileNumber: `FKD-${suffix}-${++sequence}`, type: 'GENERAL_EXECUTION', proceedingType: 'GENERAL_EXECUTION', currency: 'TRY', clientId,
        startDate: GUN, caseDate: GUN, interestType: KART[String(items[0]?.interestTypeCode ?? items[0]?.interestType)] ?? 'YASAL', metadata: { interestTypeSource: 'REQUEST_EXPLICIT' }, ...data,
      } as never,
    });
    await prisma.caseClient.create({ data: { caseId, clientId } });
    await prisma.caseDebtor.create({ data: { caseId, debtorId } });
    for (const { itemType = 'PRINCIPAL', amount = 777.43, interestType = null, interestTypeCode = null, ttk1530Terms = undefined } of items) {
      const faiz = interestType || interestTypeCode ? { interestType, interestTypeCode, interestRate: interestTypeCode === 'COMMERCIAL_FIXED' || interestTypeCode === 'CONTRACTUAL' ? 24 : null, interestStartDate: GUN } : {};
      const faizsiz = { interestAccrualStatus: 'NO_INTEREST', noInterestReason: 'Sentetik gerekçe', noInterestConfirmedById: 'sentetik-onay', noInterestConfirmedAt: GUN };
      const due = await prisma.due.create({ data: { caseId, type: itemType, amount, currency: 'TRY', description: 'Sentetik kalem', dueDate: GUN, ...faiz } as never });
      await prisma.claimItem.create({
        data: {
          tenantId, caseId, itemType, originalAmount: amount, demandedAmount: amount, amount, currency: 'TRY', description: 'Sentetik kalem', status: 'ACTIVE',
          metadata: { dueSync: { sourceDueId: due.id } }, ...(interestType || interestTypeCode ? { interestAccrualStatus: 'ACCRUES' } : faizsiz), interestTypeCode, ttk1530Terms, ...faiz,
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
  /** `.udf` indirme ucu dosya vermez (D08-03): öteki yollar üretilirken yalnız genel kapıyı söyler, dosyanın kendi engeli varsa onu. */
  const hepsi = (paths: Path[], value: unknown) => Object.fromEntries(paths.map(([name]) => [name, value === 'ÜRETİLDİ' && name.startsWith('UDF indir') ? KAPI : value]));

  const FAIZLI = (interestType: string, interestTypeCode?: string): Kalem => ({ interestType, interestTypeCode });
  it.each<[string, Record<string, unknown>, Kalem[], string | undefined, string, string?]>([
    ['sabit oranlı ticari faiz', {}, [FAIZLI('SABIT', 'COMMERCIAL_FIXED')], undefined, 'sabit oranlı ticari faiz'],
    ['sözleşme oranı', {}, [{ interestTypeCode: 'CONTRACTUAL' }], undefined, 'sözleşme faizi'],
    ['mevduat faizi', {}, [{ interestTypeCode: 'MEVDUAT_TL_KAMU' }], undefined, 'mevduat', TUR_YOK],
    ['açıkça seçilmiş temerrüt faizi', { interestType: 'TEMERRUT' }, [FAIZLI('TEMERRUT')], undefined, 'temerrüt faizi', TUR_YOK],
    ['kambiyo senedinde sabit oran', { type: 'BOND', proceedingType: 'CAMBIO' }, [FAIZLI('SABIT', 'COMMERCIAL_FIXED')], 'SENET', 'sabit oranlı ticari faiz'],
  ])('%s: UYAP dosyası hiçbir yoldan çıkmaz; tek engel kod ise metin, Word ve PDF çıkar (soru 10-B)', async (_ad, data, items, instrument, ad, kod = KOD) => {
    const id = await seedCase(data, items, instrument);
    const yuklenen = talepYollari(id).filter(([ad]) => /XML|UDF/.test(ad));
    const okunan = talepYollari(id).filter(([ad]) => !/XML|UDF/.test(ad));
    expect(yuklenen).toHaveLength(5);
    expect(await sonuc(yuklenen)).toEqual(hepsi(yuklenen, kod));
    expect(await sonuc(okunan)).toEqual(hepsi(okunan, kod === KOD ? 'ÜRETİLDİ' : kod));
    if (kod === KOD) {
      const { message } = json(await send(yuklenen[0]));
      expect(message).toContain(`${ad} isteniyor`);
      expect(message).toContain('Bu faizin UYAP kodu doğrulanmadığı için');
    }

    const uyap: Path[] = [['indir', 'GET', `/uyap-export/download/${id}`], ['XML', 'GET', `/uyap/xml/case/${id}`], ['XML indir', 'GET', `/uyap/xml/case/${id}/download`], ['eski XML', 'GET', `/documents/case/${id}/uyap-xml`]];
    for (const path of uyap) expect({ yol: path[0], durum: (await send(path)).status }).toEqual({ yol: path[0], durum: 400 });
    for (const [yol, body] of [['/uyap-export/single', { caseId: id }], ['/uyap-export/batch', { caseIds: [id] }]] as const) {
      const res = json(await send(['', 'POST', yol], body));
      expect({ yol, success: res.success, xml: res.xml, neden: kod !== KOD || JSON.stringify(res.errors).includes(`${ad} isteniyor`) }).toEqual({ yol, success: false, xml: undefined, neden: true });
    }
    expect((await send(['', 'POST', '/uyap-export/batch/download'], { caseIds: [id] })).status).toBe(400);

    // Kod kapısı ödeme emri metnini de durdurmaz; oranı aranamayan tür durdurur
    expect(await sonuc(emirYollari(id))).toEqual(hepsi(emirYollari(id), kod === TUR_YOK ? kod : 'ÜRETİLDİ'));
    if (kod !== KOD) expect(await prisma.documentArtifact.count({ where: { caseId: id } })).toBe(0);
  });

  it.each<[string, Record<string, unknown>, Kalem, string]>([
    ['avans (ticari) faizi', { interestType: 'TICARI' }, FAIZLI('TICARI', 'COMMERCIAL_AVANS_3095_2_2'), '%40,00 (TİCARİ)'],
    ['avans, kalemde yalnız ayrıntılı kod', {}, { interestTypeCode: 'COMMERCIAL_AVANS_3095_2_2' }, '%40,00 (TİCARİ)'],
    ['TTK m. 1530 (yalnız ayrıntılı kod)', {}, { interestTypeCode: 'TTK_1530', ttk1530Terms: { commercialEnterprises: true, creditorPerformed: true, subject: 'MAL', basis: 'ODEME_SURESI', basisDate: '2025-12-31', sourceReference: 'Sentetik sözleşme m.3' } }, '%41,00 (TTK 1530)'],
  ])('%s: kodu resmî listede adıyla doğrulandı, takip talebi her biçimde çıkar; UYAP dosyası yine yalnız genel kapıda durur', async (_ad, data, kalem, oran) => {
    const id = await seedCase(data, [kalem]);
    expect(await sonuc(talepYollari(id))).toEqual(hepsi(talepYollari(id), 'ÜRETİLDİ'));
    expect(json(await send(talepYollari(id)[0])).content).toContain(oran);
    for (const path of [`/uyap-export/download/${id}`, `/uyap/xml/case/${id}`]) {
      const res = await send(['', 'GET', path]);
      expect({ path, durum: res.status, kod: json(res).code }).toEqual({ path, durum: 400, kod: KAPI });
    }
  });

  it('avansın oranı doğrulanmamışsa kod açık olsa da iki belge durur', async () => {
    const id = await seedCase({ interestType: 'TICARI' }, [FAIZLI('TICARI', 'COMMERCIAL_AVANS_3095_2_2')]);
    const satir = { tenant: { tenantId }, interestType: 'COMMERCIAL_AVANS_3095_2_2' as const };
    await prisma.rateSchedule.updateMany({ where: satir, data: { status: 'TASLAK' } });
    try {
      for (const neden of Object.values(await sonuc(talepYollari(id)))) expect(neden).not.toBe('ÜRETİLDİ');
      for (const path of [`/uyap-export/download/${id}`, `/uyap/xml/case/${id}`]) expect(json(await send(['', 'GET', path])).code).not.toBe(KAPI);
    } finally {
      await prisma.rateSchedule.updateMany({ where: satir, data: { status: 'DOGRULANDI' } });
    }
  });

  it('farklı türlü iki kalem (yasal + avans): her tutar kendi oranıyla yazılır, iki belge aynıdır (GO-06H, 2)', async () => {
    const id = await seedCase({}, [FAIZLI('YASAL', 'LEGAL_3095'), { ...FAIZLI('TICARI', 'COMMERCIAL_AVANS_3095_2_2'), amount: 61.17 }]);
    // Kalem kalem yazılan cümle metin onayı bekler (soru 19-A); onay beklerken UYAP dosyası da durur (K-METIN 2, 31.12.2026)
    expect(await sonuc(talepYollari(id))).toEqual(hepsi(talepYollari(id), 'FAIZ_METNI_ONAY_BEKLIYOR'));
    await metinOnayla(prisma, tenantId, adminId, 'FAIZ_KALEM_KALEM');
    expect(await sonuc(talepYollari(id))).toEqual(hepsi(talepYollari(id), 'ÜRETİLDİ'));
    const { content } = json(await send(talepYollari(id)[0]));
    for (const part of ['1) 777,43 TL (', 'YILLIK %24,00 (YASAL) değişen oranlarda faiz; 2) 61,17 TL (', 'YILLIK %40,00 (TİCARİ) değişen oranlarda faiz.']) expect(content).toContain(part);
    await prisma.claimItem.updateMany({ where: { caseId: id, itemType: 'PRINCIPAL', interestType: 'YASAL' }, data: { interestRate: 40 } });
    expect(await sonuc(talepYollari(id))).toEqual(hepsi(talepYollari(id), 'TAKIP_UYAP_FARKI'));
    await metinOnayiniGeriAl(prisma, tenantId, adminId, ...DEGISKEN_METINLER);
  });

  it('yalnız yan alacakta ticari faiz: kod kapısı değil, karma dosyanın onay bekleyen cümlesi durdurur (soru 53-A)', async () => {
    const id = await seedCase({}, [{}, { itemType: 'OTHER', amount: 61.17, interestType: 'TICARI' }]);
    expect(await sonuc(talepYollari(id))).toEqual(hepsi(talepYollari(id), 'KARMA_FAIZ_METNI_ONAY_BEKLIYOR'));
    for (const path of [`/uyap-export/download/${id}`, `/uyap/xml/case/${id}`]) expect((await send(['', 'GET', path])).status).toBe(400);
  });

  it('kodu gerçekten doğrulanmamış tür (sabit oranlı ticari) kendi nedenini söyler', async () => {
    const { message } = json(await send(talepYollari(await seedCase({}, [{ interestType: 'SABIT', interestTypeCode: 'COMMERCIAL_FIXED' }]))[3]));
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

  it.each([['TICARI', null], ['TEMERRUT', TUR_YOK]])('dosyasız taslak (%s): temerrüt faizinde hiçbir biçim üretilmez; ticari, kanuni faizli ve faizsiz taslak üretilir', async (type, engel) => {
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
      expect({ yol: yol[0], durum: res.status, kod: res.status === 400 ? json(res).code : null }).toEqual({ yol: yol[0], durum: engel ? 400 : 201, kod: engel });
      expect((await send(yol, taslak({ type: 'YASAL' }))).status).toBe(201);
      expect((await send(yol, taslak({ type, demanded: false }))).status).toBe(201);
    }
  });
});

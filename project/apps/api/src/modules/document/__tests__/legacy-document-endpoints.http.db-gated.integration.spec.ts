jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AuthGuard } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import * as AdmZip from 'adm-zip';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as request from 'supertest';
import { metinOnayla } from '../../../../test/belge-metni-onayi';
import { tebligliUcuncuKisi, ucuncuKisiNo } from '../../../../test/tebligli-ucuncu-kisi';
import { paymentOrderNoticeText } from '../../template-engine/payment-order-notice';
import { grantClientFinance } from '../../../../test/finance-access';
import { extractPdfText, readableDocumentText } from '../../template-engine/__tests__/pdf-text-extract';
import { PREVIEW_NOTICE } from '../../template-engine/approval-preview';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { StorageModule } from '../../../common/storage/storage.module';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { CaseModule } from '../../case/case.module';
import { DocumentModule } from '../document.module';
import { ErrorLogModule } from '../../error-log/error-log.module';
import { MetricsRegistryModule } from '../../metrics-registry/metrics-registry.module';
import { PdfModule } from '../../pdf/pdf.module';
import { UyapExportModule } from '../../uyap-export/uyap-export.module';
import { UyapModule } from '../../uyap/uyap.module';
import { TemplateEngineModule } from '../../template-engine/template-engine.module';

/**
 * Eski belge uçları (/documents): doğrulanmamış oranla faiz hesaplanmaz (soru 6-A, owner kararı 27.12.2026), tutar kalemden ve
 * dosyanın para birimiyle basılır, adsız ihbarname ve alacaksız ödeme emri çıkmaz, takip yolu uyarısı döner. GERÇEK HTTP +
 * disposable PostgreSQL. Bütün değerler sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) {
  throw new Error('LEGACY-DOCUMENT DB gate blocked: CI requires an approved TEST_DATABASE_URL.');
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

describeWithDisposableDb('Eski belge uçları (HTTP + disposable PostgreSQL)', () => {
  jest.setTimeout(300_000);

  let prisma: PrismaClient;
  let app: INestApplication;
  let tenantId: string;
  let adminId: string;
  let clientId: string;
  let daireId: string;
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

    tenantId = `test-ci-eskibelge-${suffix}`;
    await prisma.tenant.create({ data: { id: tenantId, name: 'CI ESKI BELGE', slug: tenantId } });
    adminId = (
      await prisma.user.create({ data: { tenantId, email: `eskibelge-${suffix}@example.test`, name: 'Sentetik', surname: 'Yönetici', role: 'ADMIN' } })
    ).id;
    await metinOnayla(prisma, tenantId, adminId); // resmî ihtar ve işlemiş faiz metni onaylı büro; onaysız hâli belge-metni-onayi testinde
    clientId = (
      await prisma.client.create({ data: { tenantId, type: 'COMPANY', companyName: 'Sentetik Alacaklı A.Ş.', displayName: 'Sentetik Alacaklı A.Ş.', vkn: '1234567890', address: 'Sentetik Cadde No:7', city: 'İzmir' } as never })
    ).id;
    await grantClientFinance(prisma, tenantId, adminId, clientId); // kalan borç yazan yazılar mali izin ister (soru 61-A)
    daireId = (await prisma.executionOffice.create({ data: { tenantId, name: 'Sentetik 3. İcra Müdürlüğü', city: 'İzmir' } as never })).id; // alacak haczi talebinin muhatabı
    debtorId = (await prisma.debtor.create({ data: { tenantId, type: 'COMPANY', name: 'Sentetik Borçlu Ltd.' } as never })).id;
    await prisma.debtorAddress.create({ data: { debtorId, street: 'Sentetik Sokak No:1', city: 'İstanbul', fullText: 'Sentetik Sokak No:1 İstanbul' } });
  });

  afterAll(async () => {
    await app?.close();
    await prisma.documentTemplate.deleteMany({ where: { code: { endsWith: suffix } } }).catch(() => undefined);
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
  const FAIZSIZ = { interestAccrualStatus: 'NO_INTEREST', noInterestReason: 'Sentetik gerekçe', noInterestConfirmedById: 'sentetik-onaylayan', noInterestConfirmedAt: new Date('2026-01-31') };

  async function seedCase(data: Record<string, unknown>, items: Array<Record<string, unknown>>, extra: { instrument?: string } = {}): Promise<string> {
    const { id: caseId } = await prisma.case.create({
      data: {
        tenantId, fileNumber: `ESB-${suffix}-${++sequence}`, type: 'GENERAL_EXECUTION', proceedingType: 'GENERAL_EXECUTION', currency: 'TRY', clientId, executionOfficeId: daireId,
        startDate: new Date('2026-02-01'), caseDate: new Date('2026-02-01'), interestType: 'YASAL', ...data,
      } as never,
    });
    await prisma.caseClient.create({ data: { caseId, clientId } });
    const { id: caseDebtorId } = await prisma.caseDebtor.create({ data: { caseId, debtorId } });
    await tebligliUcuncuKisi(prisma, tenantId, caseId, caseDebtorId);
    for (const item of items) {
      await prisma.claimItem.create({
        data: {
          tenantId, caseId, itemType: 'PRINCIPAL', originalAmount: 1000, demandedAmount: 1000, amount: 1000, currency: 'TRY',
          description: 'Sentetik asıl alacak', dueDate: new Date('2026-02-01'), status: 'ACTIVE', ...item,
        } as never,
      });
      if (!item.itemType) {
        const faizli = item.interestAccrualStatus === 'ACCRUES';
        await prisma.due.create({
          data: {
            caseId, type: 'PRINCIPAL', amount: 1000, currency: 'TRY', description: 'Sentetik asıl alacak', dueDate: new Date('2026-02-01'),
            interestType: faizli ? 'YASAL' : null, interestRate: faizli ? 24 : null, interestStartDate: faizli ? new Date('2026-02-01') : null,
          } as never,
        });
      }
    }
    if (extra.instrument) await prisma.caseInstrument.create({ data: { tenantId, caseId, instrumentType: extra.instrument, serialNo: 'SNT-1', issueDate: new Date('2026-01-05'), amount: 1000, currency: 'TRY' } as never });
    return caseId;
  }

  /** Borçluya ait taşınmazda m. 149/b ipoteği: ödeme emri gönderilir. */
  const seedMortgage = (caseId: string) => prisma.caseCollateral.create({ data: { tenantId, caseId, collateralType: 'IPOTEK', description: 'Sentetik taşınmaz', registrationDate: new Date('2025-01-05'), mortgageDeedNature: 'DIGER', ownerStatus: 'BORCLU' } });

  const UCUNCU = { name: 'Sentetik Banka', type: 'BANKA', address: 'Sentetik adres', firstIhbarnameDate: '01.02.2026', secondIhbarnameDate: '01.03.2026' };
  /** Tutar basan eski uçlar (UYAP XML ayrıca: asıl alacaklı dosyada kendi nedeniyle durur). */
  const legacy = (caseId: string, thirdParty: object = UCUNCU): Record<string, () => request.Test> => ({
    'ödeme emri': () => get(`/documents/case/${caseId}/payment-order`),
    haciz: () => post(`/documents/case/${caseId}/seizure-notice`, { targetType: 'BANK', targetDetails: { bankName: 'Sentetik Banka' } }),
    'satış talebi': () => post(`/documents/case/${caseId}/sale-request`, { assetDetails: { items: ['Sentetik hacizli mal'], assetKind: 'DIGER' } }),
    '89/1': () => post(`/documents/case/${caseId}/ihbarname-89-1`, thirdParty),
    '89/2': () => post(`/documents/case/${caseId}/ihbarname-89-2`, { ...thirdParty, thirdPartyId: ucuncuKisiNo(caseId) }),
    '89/3': () => post(`/documents/case/${caseId}/ihbarname-89-3`, { ...thirdParty, thirdPartyId: ucuncuKisiNo(caseId) }),
    'alacak haczi': () => post(`/documents/case/${caseId}/alacak-haczi-talebi`, { externalOffice: 'Sentetik İcra', externalCaseNo: '2026/1', counterpartyName: 'Sentetik', claimAmount: 500, claimCurrency: 'EUR' }),
  });
  async function run(calls: Record<string, () => request.Test>) {
    const out: Record<string, { status: number; code?: string; text: string }> = {};
    for (const [name, send] of Object.entries(calls)) {
      const res = await send().responseType('blob');
      out[name] = { status: res.status < 300 ? 200 : res.status, code: res.status === 400 ? json(res).code : undefined, text: Buffer.isBuffer(res.body) ? readableDocumentText(res.body) : JSON.stringify(res.body) };
    }
    return out;
  }
  const codes = async (calls: Record<string, () => request.Test>) => Object.fromEntries(Object.entries(await run(calls)).map(([name, r]) => [name, r.code ?? r.status]));
  const each = (calls: object, value: unknown) => Object.fromEntries(Object.keys(calls).map((name) => [name, value]));
  const amounts = async (caseId: string) => (await get(`/documents/case/${caseId}/preview-data`).expect(200)).body.amounts;
  const template = async (code: string, category: string, templateContent: string) =>
    (await prisma.documentTemplate.create({ data: { code: `${code}_${suffix}`, name: 'Sentetik', title: 'Sentetik', category, templateContent } as never })).code;
  const ISLEMIS = { itemType: 'INTEREST', demandedAmount: 50, amount: 50, originalAmount: 50, ...FAIZSIZ };
  const ORANLI = { interestRate: 24, startDate: new Date('2025-02-01') };

  describe('soru 6-A: doğrulanmamış oran', () => {
    it.each<[string, Record<string, unknown>, Array<Record<string, unknown>>]>([
      ['faizli asıl alacak', {}, [FAIZLI]],
      ['faiz durumu belirlenmemiş asıl alacak', {}, [BELIRSIZ]],
      ['kalem kaydı olmayan eski dosya', { principalAmount: 1000 }, []],
      ['dosyada oran yazılı değil', { interestRate: null }, [FAIZLI]],
    ])('%s: bütün uçlar aynı nedenle durur; önizleme verisinde faiz ve toplam boştur', async (_ad, data, items) => {
      const caseId = await seedCase({ ...ORANLI, ...data }, items);
      expect(await codes(legacy(caseId))).toEqual(each(legacy(caseId), KOD));
      expect(await prisma.auditLog.count({ where: { tenantId, entityId: caseId } })).toBe(0);
      expect(await amounts(caseId)).toMatchObject({ principal: 1000, interest: null, total: null }); // hesaplanamadı, 0 değildir
    });

    it('kayıtlı işlemiş faiz, işleyecek faizin oranı eksikken belgeyi açmaz', async () => {
      const caseId = await seedCase(ORANLI, [FAIZLI, ISLEMIS]);
      expect(await codes(legacy(caseId))).toEqual(each(legacy(caseId), KOD));
    });

    it.each<[string, Record<string, unknown>, Array<Record<string, unknown>>]>([
      ['faiz istenmiyor', ORANLI, [FAIZSIZ]],
      ['işlemiş faiz tutarı kalemle girilmiş', ORANLI, [FAIZSIZ, ISLEMIS]],
    ])('%s: bugünkü gibi çıkar, faiz eklenmez', async (ad, data, items) => {
      const caseId = await seedCase(data, items);
      if (items.includes(ISLEMIS)) {
        // Soru 12-A: işlemiş faiz eski dosya satırlarında yoksa takip talebi durur; ödeme emri de tek başına çıkmaz
        expect(await codes({ 'ödeme emri': legacy(caseId)['ödeme emri'] })).toEqual({ 'ödeme emri': 'TAKIP_UYAP_FARKI' });
        await prisma.due.create({ data: { caseId, type: 'INTEREST', amount: 50, currency: 'TRY', dueDate: new Date('2026-02-01'), accruesInterest: false } as never });
        await prisma.auditLog.deleteMany({ where: { tenantId, entityId: caseId } }); // fark kaydı ve avukat kararı kendi testinde ölçülür
      }
      expect(await codes(legacy(caseId))).toEqual(each(legacy(caseId), 200));
      const interest = ad.startsWith('işlemiş') ? 50 : 0;
      expect(await amounts(caseId)).toMatchObject({ principal: 1000, interest, total: 1000 + interest });
    });

    it('yalnız yan alacakta faiz türü seçili: eski UYAP XML sessizce faizsiz çıkmaz', async () => {
      const yan = { itemType: 'ATTORNEY_FEE', ...BELIRSIZ };
      const xml = (caseId: string) => ({ xml: () => get(`/documents/case/${caseId}/uyap-xml`) });
      expect(await codes(xml(await seedCase({}, [{ ...yan, interestType: 'YASAL' }])))).toEqual({ xml: 'UYAP_TAKIP_TALEBI_FAIZ_FARKI' });
      expect(await codes(xml(await seedCase({}, [yan])))).toEqual({ xml: 'FAIZ_DURUMU_BELIRSIZ' }); // 69-A b
      expect(await codes(xml(await seedCase({}, [{ ...yan, ...FAIZSIZ }])))).toEqual({ xml: 'UYAP_DOSYASI_VERILMIYOR' });
    });
  });

  it('yedi eski uç da açılabilen gerçek PDF verir; başlık, taraf ve Türkçe harfler sayfada okunur', async () => {
    const caseId = await seedCase({}, [{ ...FAIZSIZ, itemType: 'PRINCIPAL', amount: 777.43, demandedAmount: 777.43, originalAmount: 777.43 }]);
    const BASLIK: Record<string, string> = {
      'ödeme emri': 'ÖDEME EMRİ', haciz: 'HACİZ MÜZEKKERESİ', 'satış talebi': 'SATIŞ TALEBİ', '89/1': 'BİRİNCİ HACİZ İHBARNAMESİ (89/1)',
      '89/2': 'İKİNCİ HACİZ İHBARNAMESİ (89/2)', '89/3': 'ÜÇÜNCÜ HACİZ İHBARNAMESİ (89/3)', 'alacak haczi': 'ALACAK HACZİ TALEBİ',
    };
    for (const [name, send] of Object.entries(legacy(caseId))) {
      const body = (await send().responseType('blob')).body as Buffer;
      const pdf = body.subarray(0, 5).toString('latin1') === '%PDF-' ? extractPdfText(body) : null;
      const text = readableDocumentText(body);
      expect({ name, sayfa: (pdf?.pageCount ?? 0) > 0, gomulu: pdf?.fonts.every((font) => !font.standard), baslik: text.includes(BASLIK[name]), borclu: text.includes('Sentetik Borçlu Ltd.'), tutar: text.includes('₺777,43'), ham: /"text":|undefined/.test(text) })
        .toEqual({ name, sayfa: true, gomulu: true, baslik: true, borclu: true, tutar: true, ham: false });
    }
  });

  it('ödeme emri yasal süreleri takip yoluna göre yazar; 89/3 üç yolu ve süreleri birlikte söyler', async () => {
    const metin = async (caseId: string, yol: string) => (await run({ yol: () => (yol === '89/3' ? legacy(caseId)[yol]() : get(`/documents/case/${caseId}/payment-order`)) })).yol.text;
    const ilamsiz = await seedCase({}, [FAIZSIZ]);
    const adi = await metin(ilamsiz, 'emir');
    expect(adi).toContain('tebliğinden itibaren 7 GÜN içinde yukarıda yazılı borcu ve takip masraflarını icra dairesinin banka hesabına ödemeniz'); // m. 60/2-2
    expect(adi).toContain('aynı süre içinde icra dairesine bildirmeniz'); // m. 62
    expect(adi).not.toMatch(/10 GÜN|5 GÜN|icra mahkemesine/);
    expect(adi).toMatch(/alacaklının talebi üzerine.*üç ayı geçmemek üzere hapisle tazyik olunacağınız \(İİK m\. 76\)/); // m. 60/2-4, S44

    const kambiyo = await metin(await seedCase({ proceedingType: 'CAMBIO' }, [FAIZSIZ], { instrument: 'BONO' }), 'emir');
    expect(kambiyo).toContain('10 GÜN içinde yukarıda yazılı borcu'); // m. 168/2
    expect(kambiyo).toMatch(/kambiyo senedi niteliğinde değilse 5 GÜN içinde icra mahkemesine şikâyet/); // m. 168/3
    expect(kambiyo).toMatch(/imza size ait değilse .* 5 GÜN içinde .* icra mahkemesine/); // m. 168/4
    expect(kambiyo).not.toMatch(/7 GÜN|icra dairesine bildir/);

    const uc = await metin(ilamsiz, '89/3');
    expect(uc).toMatch(/15 \(onbeş\) gün içinde borcu icra dairesinin banka hesabına yatırmanız, yedinizde sayılan malı icra dairesine teslim etmeniz ya da .*menfi tespit davası açmanız/);
    expect(uc).toContain('bu ihbarnamenin tebliğinden itibaren 20 (yirmi) gün içinde');
    expect(uc).not.toMatch(/belgeyi 15 gün/);
  });

  it('rehin, ipotek ve iflas dosyasında ödeme emri o yolun süresini yazar; türü belirsizse, icra emrinde ve süresi uymayan kayıtlı şablonda belge durur', async () => {
    const emir = (caseId: string) => ({ pdf: () => get(`/documents/case/${caseId}/payment-order`), metin: () => get(`/template-engine/odeme-emri/case/${caseId}`), xml: () => get(`/template-engine/case/${caseId}/xml?type=odeme-emri`) });
    const sablon = await template('ODEME_EMRI_SURE', 'ODEME_EMRI', 'İşbu ödeme emrinin tebliğinden itibaren 10 GÜN içinde ödeyin.');
    const yerTutuculu = await template('ODEME_EMRI_YER_TUTUCU', 'ODEME_EMRI', '{{paymentDays}} GÜN içinde ödeyin; {{objectionDays}} GÜN içinde itiraz edin. {{paymentOrderNotice}}');
    const rehinAlanli = await template('ODEME_EMRI_REHIN_ALANI', 'ODEME_EMRI', '{{pledgeInfo}}\n{{paymentDays}} GÜN içinde ödeyin; {{objectionDays}} GÜN içinde itiraz edin. {{paymentOrderNotice}}');
    for (const [data, gunler] of [
      [{ proceedingType: 'MORTGAGE' }, [30, 7]], [{ executionPath: 'IPOTEK' }, [30, 7]], [{ executionPath: 'IFLAS' }, [7]],
      [{ proceedingType: 'BANKRUPTCY', bankruptcyType: 'CAMBIO', executionPath: 'IFLAS' }, [5]],
    ] as Array<[Record<string, unknown>, number[]]>) {
      const caseId = await seedCase(data, [FAIZSIZ]);
      const ipotek = gunler[0] === 30;
      if (ipotek) await seedMortgage(caseId);
      const out = await run(emir(caseId));
      expect({ data, pdf: out.pdf.status, metin: out.metin.status, xml: out.xml.code }).toEqual({ data, pdf: 200, metin: 200, xml: 'ODEME_EMRI_BELGE_KODU_YOK' });
      for (const text of [out.pdf.text, out.metin.text]) {
        expect([...new Set([...text.matchAll(/(\d+) G[ÜU]N/g)].map((m) => Number(m[1])))]).toEqual(gunler);
        expect(text).not.toMatch(/hapis|mal beyan/i);
      }
      expect(await codes({ sablon: () => get(`/documents/case/${caseId}/generate/${sablon}`) })).toEqual({ sablon: 'SABLON_SURESI_UYUSMUYOR' });
      if (ipotek) expect(await codes({ sablon: () => get(`/documents/case/${caseId}/generate/${yerTutuculu}`) })).toEqual({ sablon: 'SABLONDA_REHIN_BILGISI_YOK' });
      const dolan = (await get(`/documents/case/${caseId}/generate/${ipotek ? rehinAlanli : yerTutuculu}`).expect(200)).body.content;
      expect(dolan).toBe(`${ipotek ? '\nREHİN BİLGİSİ:\nRehnedilen: Sentetik taşınmaz\nİpotek belgesi: 05.01.2025\n\n' : ''}${gunler[0]} GÜN içinde ödeyin; ${gunler[1] ?? gunler[0]} GÜN içinde itiraz edin. ${paymentOrderNoticeText(ipotek ? 'IPOTEK' : gunler[0] === 5 ? 'IFLAS_KAMBIYO' : 'IFLAS_ADI')}`);

      // Takip talebinin 9. maddesi aynı kayıttan: rehin / ipotek / iflas dosyasında "HACİZ" yazmaz
      const yol = gunler[0] === 30 ? 'İPOTEK' : gunler[0] === 5 ? 'KAMBİYO SENETLERİNE MAHSUS İFLAS YOLU' : 'İFLAS';
      const talep = await run({ metin: () => get(`/template-engine/takip-talebi/case/${caseId}`), pdf: () => get(`/template-engine/case/${caseId}/pdf`) });
      const word = await get(`/template-engine/case/${caseId}/word`).responseType('blob');
      talep.word = { status: word.status, text: new AdmZip(word.body as Buffer).readAsText('word/document.xml').replace(/<[^>]*>/g, ' ') };
      for (const [ad, { status, text }] of Object.entries(talep)) {
        const madde9 = /9-Alacaklının.{0,45}?seçtiği\P{L}*(KAMBİYO SENETLERİNE MAHSUS \p{L}+ YOLU|\p{L}+)/su.exec(ad === 'metin' ? text.replace(/\\n/g, ' ') : text)?.[1];
        expect({ data, ad, status, madde9 }).toEqual({ data, ad, status: 200, madde9: yol });
      }
    }
    for (const data of [{ executionPath: 'REHIN' }, { proceedingType: 'PLEDGE' }, { proceedingType: 'BANKRUPTCY' }, { proceedingType: 'PUBLIC_RECEIVABLE' }]) {
      const caseId = await seedCase(data, [FAIZSIZ]);
      expect({ data, kod: await codes(emir(caseId)) }).toEqual({ data, kod: each(emir(caseId), 'ODEME_EMRI_SURESI_BELIRSIZ') });
      expect(await prisma.auditLog.count({ where: { tenantId, entityId: caseId } })).toBe(0);
    }
  });

  it('S47: 6183 dosyasında ödeme emri hiçbir çıkış yolundan çıkmaz, iz ve belge kaydı bırakmaz', async () => {
    const hazir = await template('ODEME_EMRI_HAZIR_6183', 'ODEME_EMRI', '{{paymentOrderNotice}}');
    for (const data of [{ proceedingType: 'PUBLIC_RECEIVABLE' }, { proceedingType: 'PUBLIC_RECEIVABLE', executionPath: 'IPOTEK' }, { proceedingType: 'PUBLIC_RECEIVABLE', subType: 'ILAMSIZ' }]) {
      const caseId = await seedCase(data, [FAIZSIZ]);
      const tur = (yol: string) => () => get(`/template-engine/case/${caseId}/${yol}?type=odeme-emri`);
      const yollar = {
        metin: () => get(`/template-engine/odeme-emri/case/${caseId}`), 'eski PDF': () => get(`/documents/case/${caseId}/payment-order`), sablon: () => get(`/documents/case/${caseId}/generate/${hazir}`),
        pdf: tur('pdf'), word: tur('word'), udf: tur('udf'), 'udf indirme': tur('udf/download'), xml: tur('xml'),
        ...Object.fromEntries(['pdf', 'docx', 'xml'].map((bicim) => [`kayıtlı ${bicim}`, () => post(`/template-engine/cases/${caseId}/documents/${bicim}?type=odeme-emri`)])),
      };
      const sonuc = await run(yollar);
      expect({ data, kod: Object.fromEntries(Object.entries(sonuc).map(([ad, r]) => [ad, r.code ?? r.status])) }).toEqual({ data, kod: each(yollar, 'ODEME_EMRI_SURESI_BELIRSIZ') });
      for (const { text } of Object.values(sonuc)) expect(text).toContain('6183 sayılı Kanun kapsamındaki kamu alacağı takibinde ödeme emri üretimi kapalıdır');
      expect(await codes({ icra: () => get(`/template-engine/icra-emri/case/${caseId}`) })).not.toEqual({ icra: 200 });
      expect(await prisma.auditLog.count({ where: { tenantId, entityId: caseId } })).toBe(0);
      expect(await prisma.documentArtifact.count({ where: { caseId } })).toBe(0);
    }
    const taslak = { caseType: 'PUBLIC_RECEIVABLE', subCategory: '' };
    expect((await post('/template-engine/odeme-emri', taslak)).status).toBe(400);
  });

  it('S46: hazır ihtar alanı dosyanın kendi yolunun paragrafını basar; ekrana metnin sürümü ve onaylı olduğu gider; elle yazılmış ihtar çıkmaz', async () => {
    const hazir = await template('ODEME_EMRI_HAZIR', 'ODEME_EMRI', '{{pledgeInfo}}\n{{paymentOrderNotice}}');
    const elle = await template('ODEME_EMRI_ALANLI', 'ODEME_EMRI', '{{pledgeInfo}}\n{{paymentDays}} GÜN içinde ödeyin; {{objectionDays}} GÜN içinde itiraz edin.');
    for (const [data, extra, key, metin] of [
      [{}, {}, 'ODEME_EMRI_ILAMSIZ', /7 GÜN içinde.*icra dairesine bildirmeniz/], [{ proceedingType: 'CAMBIO' }, { instrument: 'BONO' }, 'ODEME_EMRI_KAMBIYO', /10 GÜN içinde.*5 GÜN içinde icra mahkemesine/],
      [{ proceedingType: 'MORTGAGE' }, {}, 'ODEME_EMRI_IPOTEK', /30 GÜN içinde.*taşınmazın satışını/],
    ] as Array<[Record<string, unknown>, { instrument?: string }, string, RegExp]>) {
      const caseId = await seedCase(data, [FAIZSIZ], extra);
      if (data.proceedingType === 'MORTGAGE') await seedMortgage(caseId);
      const { body } = await get(`/documents/case/${caseId}/generate/${hazir}`).expect(200);
      expect(body.content).toMatch(metin);
      expect(body.officialText).toMatchObject({ key, approval: 'ONAYLI', message: expect.stringMatching(/sürüm .*onaylı/) });
      expect(await codes({ elle: () => get(`/documents/case/${caseId}/generate/${elle}`) })).toEqual({ elle: 'SABLON_IHTARI_ONAYSIZ' });
    }
  });

  it('haciz müzekkeresi ve satış talebi hedefi yazılmadan yer tutucuyla çıkmaz', async () => {
    const caseId = await seedCase({}, [FAIZSIZ]);
    const haciz = (body: object) => ({ x: () => post(`/documents/case/${caseId}/seizure-notice`, body) });
    const satis = (body: object) => ({ x: () => post(`/documents/case/${caseId}/sale-request`, body) });
    for (const body of [{}, { targetType: 'BANKA', targetDetails: { bankName: 'Sentetik' } }, { targetType: 'toString', targetDetails: {} }]) {
      expect({ body, kod: await codes(haciz(body)) }).toEqual({ body, kod: { x: 'HACIZ_HEDEFI_TANINMIYOR' } });
    }
    for (const body of [{ targetType: 'BANK' }, { targetType: 'BANK', targetDetails: { bankName: ' ' } }, { targetType: 'VEHICLE', targetDetails: { plate: 5 } }, { targetType: 'SALARY', targetDetails: { bankName: 'Sentetik' } }]) {
      expect({ body, kod: await codes(haciz(body)) }).toEqual({ body, kod: { x: 'HACIZ_HEDEFI_EKSIK' } });
    }
    for (const assetDetails of [{}, { items: [] }, { items: ['Sentetik', ' '] }, { items: [{ ad: 'x' }] }, { items: 'metin' }, { type: 'ARAC', description: 'Sentetik' }]) {
      expect({ assetDetails, kod: await codes(satis({ assetDetails })) }).toEqual({ assetDetails, kod: { x: 'SATILACAK_MAL_EKSIK' } });
    }
    for (const assetKind of [undefined, '', 'TAŞIT', 'arac']) { // araçta muhafaza da istenir (İİK m. 106): tür tahmin edilmez
      expect({ assetKind, kod: await codes(satis({ assetDetails: { items: ['Sentetik'], assetKind } })) }).toEqual({ assetKind, kod: { x: 'MAL_TURU_EKSIK' } });
    }
    const metin = async (calls: Record<string, () => request.Test>) => (await run(calls)).x.text;
    expect(await metin(haciz({ targetType: 'VEHICLE', targetDetails: { plate: '00 SNT 00' } }))).toContain('adına kayıtlı 00 SNT 00 üzerine');
    expect(await metin(haciz({ targetType: 'SALARY', targetDetails: { employer: 'Sentetik İşyeri' } }))).toContain('Sentetik İşyeri');
    expect(await codes(haciz({ targetType: 'PROPERTY' }))).toEqual({ x: 200 });
    expect(await metin(satis({ assetDetails: { items: ['Sentetik hacizli mal'], assetKind: 'DIGER' } }))).toContain('Sentetik hacizli mal');
  });

  it('dış dosyanın bilgisi eksikse alacak haczi talebi nedeniyle durur, sunucu hatası vermez', async () => {
    const caseId = await seedCase({}, [FAIZSIZ]);
    const tam = { externalOffice: 'Sentetik İcra', externalCaseNo: '2026/1', counterpartyName: 'Sentetik', claimAmount: 500 };
    for (const [eksik, ad] of [[{ externalOffice: '' }, 'icra dairesi'], [{ externalCaseNo: undefined }, 'dosya numarası'], [{ counterpartyName: undefined }, 'karşı tarafın adı'], [{ claimAmount: undefined }, 'alacak tutarı']] as const) {
      const res = await post(`/documents/case/${caseId}/alacak-haczi-talebi`, { ...tam, ...eksik });
      expect([res.status, res.body.code, res.body.eksikler]).toEqual([400, 'DIS_DOSYA_BILGISI_EKSIK', [ad]]);
    }
  });

  describe('para birimi ve tutar kaynağı', () => {
    const USD = { currency: 'USD', ...FAIZSIZ };

    it('dolar dosyada hiçbir uç TL işareti basmaz; dış dosyanın tutarı kendi para birimiyle yazılır', async () => {
      const KUR = { fxRateType: 'EFEKTIF_SATIS', fxRate: 40, exchangeDate: new Date('2026-02-01'), fxRateSource: 'Sentetik bülten', fxTlEquivalent: 40_000 };
      const caseId = await seedCase({ currency: 'USD', fxClaimForm: 'FIILI_ODEME_KURU', ...KUR }, [{ ...USD, itemType: 'PRINCIPAL' }]);
      const out = await run(legacy(caseId));
      for (const [ad, r] of Object.entries(out)) expect({ ad, status: r.status, tl: /₺|TRY/.test(r.text), dolar: r.text.includes('$1.000,00') }).toEqual({ ad, status: 200, tl: false, dolar: true });
      expect(out['alacak haczi'].text).toContain('€500,00');
      expect(out['ödeme emri'].text).toContain('Türk Lirası karşılığı: 40.000,00 TL');
      // Kur bilgisi yazılmamış dövizli dosyada ödeme emri karşılıksız basılmaz, nedeniyle durur (H-05)
      const kursuz = await seedCase({ currency: 'USD', fxClaimForm: 'FIILI_ODEME_KURU' }, [{ ...USD, itemType: 'PRINCIPAL' }]);
      expect(await codes({ emir: () => get(`/documents/case/${kursuz}/payment-order`) })).toEqual({ emir: 'DOVIZ_TALEP_BILGISI_EKSIK' });
    });

    it.each([['XX'], ['TL'], [5]])('dış dosyanın para birimi tanınmıyorsa belge nedeniyle durur: %j', async (claimCurrency) => {
      const caseId = await seedCase({}, [FAIZSIZ]);
      const govde = { externalOffice: 'Sentetik İcra', externalCaseNo: '2026/1', counterpartyName: 'Sentetik', claimAmount: 500, claimCurrency };
      expect(await codes({ haciz: () => post(`/documents/case/${caseId}/alacak-haczi-talebi`, govde) })).toEqual({ haciz: 'DIS_DOSYA_PARA_BIRIMI_GECERSIZ' });
    });

    it('karma para birimli dosya tek toplamla basılmaz', async () => {
      const caseId = await seedCase({ currency: 'TRY' }, [{ ...FAIZSIZ, itemType: 'PRINCIPAL' }, { ...USD, itemType: 'EXPENSE' }]);
      expect(await codes(legacy(caseId))).toEqual(each(legacy(caseId), 'BELGE_TOPLAMI_PARA_BIRIMI_GECERSIZ'));
    });

    it('kalem kaydı varken dosyadaki eski tutara düşülmez', async () => {
      const eski = { principalAmount: 77777 };
      expect(await amounts(await seedCase(eski, [{ ...FAIZSIZ, itemType: 'PRINCIPAL' }]))).toMatchObject({ principal: 1000, total: 1000 });
      expect(await amounts(await seedCase(eski, [{ ...FAIZSIZ, itemType: 'EXPENSE' }]))).toMatchObject({ principal: 0, expenses: 1000, total: 1000 });
      expect(await amounts(await seedCase(eski, [{ ...FAIZSIZ, itemType: 'PRINCIPAL', status: 'CANCELLED' }]))).toMatchObject({ principal: 0, total: 0 });
      expect(await amounts(await seedCase(eski, []))).toMatchObject({ principal: 77777, total: null }); // faizi istenen eski dosyada oran yok
    });

    it('alacak tutarını sabit TL ile yazan şablon dolar dosyada belge üretmez; TL dosyada yazılır', async () => {
      const code = await template('SENTETIK_HACIZ', 'HACIZ_MUZEKKERESI', 'Borç: {{principal}} TL, toplam {{total}} TL');
      const content = async (caseId: string) => (await get(`/documents/case/${caseId}/generate/${code}`).expect(200)).body.content;
      const usd = await seedCase({ currency: 'USD', fxClaimForm: 'FIILI_ODEME_KURU' }, [{ ...USD, itemType: 'PRINCIPAL' }]);
      expect(await codes({ usd: () => get(`/documents/case/${usd}/generate/${code}`) })).toEqual({ usd: 'DOCUMENT_TEMPLATE_NOT_SUITABLE' });
      expect(await content(await seedCase({}, [FAIZSIZ]))).toBe(`${PREVIEW_NOTICE}\n\nBorç: 1.000,00 TL, toplam 1.000,00 TL`); // kayıtlı haciz şablonu taslaktır (S5-A, S44-A)
    });
  });

  it.each([[{}], [{ name: '' }], [{ name: '   ' }], [{ name: 5 }]])('89 ihbarnamesi üçüncü kişinin adı olmadan üretilmez: %j', async (thirdParty) => {
    const caseId = await seedCase({}, [FAIZSIZ]);
    const { '89/1': bir, '89/2': iki, '89/3': uc } : Record<string, () => request.Test> = legacy(caseId, thirdParty);
    expect(await codes({ bir, iki, uc })).toEqual({ bir: 'UCUNCU_KISI_ADI_EKSIK', iki: 'UCUNCU_KISI_ADI_EKSIK', uc: 'UCUNCU_KISI_ADI_EKSIK' });
  });

  describe('89/2 ve 89/3: önceki ihbarname tarihi (69-A c)', () => {
    const ad = { name: 'Sentetik Banka', type: 'BANKA' };
    it.each<[string, object, unknown, unknown]>([
      ['iki tarih de yok', {}, 'IHBARNAME_TARIHI_EKSIK', 'IHBARNAME_TARIHI_EKSIK'],
      ['yalnız ilk tarih var', { firstIhbarnameDate: '01.02.2026' }, 200, 'IHBARNAME_TARIHI_EKSIK'],
      ['boş metin', { firstIhbarnameDate: ' ', secondIhbarnameDate: '' }, 'IHBARNAME_TARIHI_EKSIK', 'IHBARNAME_TARIHI_EKSIK'],
      ['tarih olmayan metin', { firstIhbarnameDate: 'undefined', secondIhbarnameDate: '01.03.2026' }, 'IHBARNAME_TARIHI_EKSIK', 'IHBARNAME_TARIHI_EKSIK'],
      ['takvimde olmayan gün', { firstIhbarnameDate: '31.02.2026', secondIhbarnameDate: '01.03.2026' }, 'IHBARNAME_TARIHI_EKSIK', 'IHBARNAME_TARIHI_EKSIK'],
      ['ikinci ihbarname birinciden önce', { firstIhbarnameDate: '01.03.2026', secondIhbarnameDate: '01.02.2026' }, 200, 'IHBARNAME_TARIHI_EKSIK'],
      ['iki tarih de girilmiş (nokta ve ISO)', { firstIhbarnameDate: '01.02.2026', secondIhbarnameDate: '2026-03-01' }, 200, 200],
    ])('%s', async (_ad, tarihler, iki, uc) => {
      const caseId = await seedCase({}, [FAIZSIZ]);
      const govde = { ...ad, ...tarihler };
      expect(await codes({ '89/2': legacy(caseId, govde)['89/2'], '89/3': legacy(caseId, govde)['89/3'] })).toEqual({ '89/2': iki, '89/3': uc });
    });

    it('ileti hangi tarihin eksik olduğunu söyler', async () => {
      const caseId = await seedCase({}, [FAIZSIZ]);
      const { message } = json(await post(`/documents/case/${caseId}/ihbarname-89-3`, { ...ad, firstIhbarnameDate: '01.02.2026' }).responseType('blob'));
      expect(message).toContain('89/2');
      expect(message).not.toContain('89/1');
    });
  });

  describe('belgeye girecek alacak yok', () => {
    it('hiç alacak girilmemiş ya da hepsi iptal: tutar basan hiçbir eski uç 0,00 TL belge vermez (69-A a)', async () => {
      const code = await template('TAKIP_TALEBI_BOS', 'TAKIP_TALEBI', 'Tutar: {{principal}} TL');
      const haciz = await template('HACIZ_BOS', 'HACIZ_MUZEKKERESI', 'Tutar: {{total}} TL');
      const calls = (caseId: string) => ({ ...legacy(caseId), sablon: () => get(`/documents/case/${caseId}/generate/${code}`), 'haciz şablonu': () => get(`/documents/case/${caseId}/generate/${haciz}`), xml: () => get(`/documents/case/${caseId}/uyap-xml`) });
      const bos = await seedCase({}, []);
      expect(await codes(calls(bos))).toEqual(each(calls(bos), 'ALACAK_KALEMI_YOK'));
      const iptal = await seedCase({}, [{ ...FAIZSIZ, status: 'CANCELLED', itemType: 'PRINCIPAL' }]);
      expect(await codes(calls(iptal))).toEqual(each(calls(iptal), 'UYAP_ETKIN_ALACAK_YOK'));
    });

    it('ödeme emri ve takip şablonu UYAP ile aynı nedenle durur; önizleme verisi okunur', async () => {
      const code = await template('TAKIP_TALEBI_SENTETIK', 'TAKIP_TALEBI', 'Tutar: {{principal}} TL');
      const caseId = await seedCase({ principalAmount: 77777 }, [{ ...FAIZSIZ, status: 'CANCELLED', itemType: 'PRINCIPAL' }]);
      const calls = { emir: () => get(`/documents/case/${caseId}/payment-order`), sablon: () => get(`/documents/case/${caseId}/generate/${code}`) };
      expect(await codes(calls)).toEqual(each(calls, 'UYAP_ETKIN_ALACAK_YOK'));
      expect(await amounts(caseId)).toMatchObject({ total: 0 });
    });
  });

  describe('kayıtlı şablondaki sabit faiz sözü (soru 55-A)', () => {
    const FAIZ_SOZU = /faiz/i;
    const KAPALI = 'SABLON_FAIZ_BOLUMU_YAZILAMIYOR';
    /** Kurulumla gelen genel takip talebi şablonunun gerçek metni. */
    const kurulumMetni = () => {
      const kaynak = readFileSync(join(__dirname, '../../../../prisma/seed-document-templates.ts'), 'utf8');
      return /code: 'TAKIP_TALEBI_GENEL'[\s\S]*?templateContent: `([\s\S]*?)`/.exec(kaynak)![1];
    };
    const uret = (caseId: string, code: string) => get(`/documents/case/${caseId}/generate/${code}`);

    it('faiz istenmeyen dosyada faiz satırları ve faiz isteği çıkar, talep cümlesinin gerisi kalır', async () => {
      const metin = kurulumMetni();
      expect(metin).toMatch(FAIZ_SOZU);
      const code = await template('TAKIP_TALEBI_KURULUM', 'TAKIP_TALEBI', metin);
      const { content } = (await uret(await seedCase({}, [FAIZSIZ]), code).expect(200)).body;
      expect(content).not.toMatch(FAIZ_SOZU);
      expect(content).toContain("Yukarıda belirtilen asıl alacak 1.000,00 TL'nin tahsili için icra takibi başlatılmasını, borçluya ödeme emri gönderilmesini talep ederim.");
      expect(content).toContain('Asıl Alacak: 1.000,00 TL\n\nTALEP:');
    });

    it('çıkarılamayan faiz isteği kalıyorsa belge verilmez', async () => {
      const code = await template('TAKIP_TALEBI_BASKA', 'TAKIP_TALEBI', 'Borcun {{principal}} TL olarak, en yüksek banka mevduat faizini de ekleyerek tahsilini isterim.');
      const caseId = await seedCase({}, [FAIZSIZ]);
      expect(await codes({ sablon: () => uret(caseId, code) })).toEqual({ sablon: KAPALI });
    });

    it('faizin istenmediğini söyleyen cümle istek sayılmaz (eski ve yeni yazılışı aynı); yanındaki gerçek istek yine belgeyi durdurur', async () => {
      const caseId = await seedCase({}, [FAIZSIZ]);
      for (const [no, soz] of ['itibaren (bu gün dahil) faiz istenmemektedir', 'sonra faiz istenmemektedir'].entries()) {
        const sade = await template(`SENTETIK_BITIS_${no}`, 'DIGER', `Alacak için 15.12.2026 tarihinden ${soz}.`);
        expect((await uret(caseId, sade).expect(200)).body.content).toContain(`15.12.2026 tarihinden ${soz}.`);
        const istekli = await template(`SENTETIK_BITIS_ISTEK_${no}`, 'DIGER', `Alacak için 15.12.2026 tarihinden ${soz}; 01.11.2026 gününden itibaren yasal faiz istenir.`);
        expect(await codes({ sablon: () => uret(caseId, istekli) })).toEqual({ sablon: KAPALI });
      }
    });

    it('faiz istenen dosyada sabit metin de, faizi hiç yazmayan takip talebi de çıkmaz; ödeme emri şablonu da faizi düşürerek çıkmaz', async () => {
      const kurulum = await template('TAKIP_TALEBI_KURULUM2', 'TAKIP_TALEBI', kurulumMetni());
      const sessiz = await template('TAKIP_TALEBI_SESSIZ', 'TAKIP_TALEBI', 'Tutar: {{principal}} TL');
      const digerTur = await template('SENTETIK_DILEKCE', 'DIGER', 'Alacağın 01.02.2026 tarihinden itibaren işleyecek yasal faizi ile birlikte tahsili');
      const emir = await template('ODEME_EMRI_SESSIZ', 'ODEME_EMRI', 'Asıl Alacak: {{principal}} TL\nİşlemiş Faiz: {{interest}} TL\n{{paymentOrderNotice}}');
      // Durumu yazılmamış asıl alacakta talep faizli, UYAP satırı faizsizdir: takip talebi ve ödeme emri şablonu önce farkla durur (soru 23-A, 12-A)
      for (const [data, items, talep] of [[{}, [FAIZLI], KAPALI], [{}, [BELIRSIZ], 'TAKIP_UYAP_FARKI'], [{ principalAmount: 1000 }, [], KAPALI]] as Array<[object, object[], string]>) {
        const caseId = await seedCase({ ...data }, items as Array<Record<string, unknown>>);
        const calls = { kurulum: () => uret(caseId, kurulum), sessiz: () => uret(caseId, sessiz), digerTur: () => uret(caseId, digerTur), emir: () => uret(caseId, emir) };
        expect(await codes(calls)).toEqual({ kurulum: talep, sessiz: talep, digerTur: KAPALI, emir: talep }); // emir: soru 12-A
      }
    });

    it('faiz durumu yazılmamış yan alacakta takip talebi şablonu kalem adıyla durur', async () => {
      const code = await template('TAKIP_TALEBI_YAN', 'TAKIP_TALEBI', 'Tutar: {{principal}} TL');
      const caseId = await seedCase({}, [FAIZSIZ, { itemType: 'PENALTY', ...BELIRSIZ }]);
      expect(await codes({ sablon: () => uret(caseId, code) })).toEqual({ sablon: 'FAIZ_DURUMU_BELIRSIZ' });
    });
  });

  describe('takip yolu uyarısı', () => {
    const KOD_UYARI = 'ILAMSIZ_SECILDI_ILAM_KAYDI_VAR';

    it('ilamsız seçilmiş ilam kayıtlı dosyada eksik uçlar da uyarır; ilamsız dosyada uyarı yok', async () => {
      const code = await template('ODEME_EMRI_SENTETIK', 'ODEME_EMRI', 'Tutar: {{principal}} TL {{paymentOrderNotice}}');
      const uyarilar = async (caseId: string) => ({
        emir: (await get(`/documents/case/${caseId}/payment-order`)).headers['x-takip-yolu-uyari'],
        xml: (await get(`/documents/case/${caseId}/uyap-xml`)).headers['x-takip-yolu-uyari'],
        indir: (await get(`/uyap-export/download/${caseId}`).expect(400)).headers['x-takip-yolu-uyari'],
        toplu: (await post('/uyap-export/batch/download', { caseIds: [caseId] }).expect(400)).headers['x-takip-yolu-uyari'],
        sablon: (await get(`/documents/case/${caseId}/generate/${code}`).expect(200)).body.pathWarnings?.length,
      });
      const ilamli = await seedCase({}, [FAIZSIZ]);
      await prisma.caseJudgment.create({ data: { tenantId, caseId: ilamli, courtName: 'Sentetik Mahkeme', caseNo: '2026/1', decisionNo: '2026/2', decisionDate: new Date('2026-01-01') } as never });
      expect(await uyarilar(ilamli)).toEqual({ emir: KOD_UYARI, xml: KOD_UYARI, indir: KOD_UYARI, toplu: KOD_UYARI, sablon: 1 });
      expect(await uyarilar(await seedCase({}, [FAIZSIZ]))).toEqual({ emir: undefined, xml: undefined, indir: undefined, toplu: undefined, sablon: undefined });
    });
  });
});

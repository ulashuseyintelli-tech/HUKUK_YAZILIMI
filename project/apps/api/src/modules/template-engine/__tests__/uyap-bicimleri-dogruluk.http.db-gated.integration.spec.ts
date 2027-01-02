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
import * as request from 'supertest';
import { create } from 'xmlbuilder2';
import { metinOnayiniGeriAl, metinOnayla } from '../../../../test/belge-metni-onayi';
import { sentetikOranSatirlari, sentetikOranSil } from '../../../../test/sentetik-oran-satirlari';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { StorageModule } from '../../../common/storage/storage.module';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { CaseModule } from '../../case/case.module';
import { DocumentModule } from '../../document/document.module';
import { ErrorLogModule } from '../../error-log/error-log.module';
import { MetricsRegistryModule } from '../../metrics-registry/metrics-registry.module';
import { KAPI, KAPI_ILETISI } from '../../uyap/__tests__/uyap-ic-veri';
import { UyapExportModule } from '../../uyap-export/uyap-export.module';
import { UyapModule } from '../../uyap/uyap.module';
import { UyapXmlService } from '../../uyap/uyap-xml.service';
import { DOCUMENT_TEXT_KEYS, isOfficialTextKey, type DocumentTextKey } from '../document-text-registry';
import { TemplateEngineModule } from '../template-engine.module';
import { readableDocumentText } from './pdf-text-extract';

/** D08 denetimi: XML / UDF çıktıları ile UYAP uçlarının içeriği, nedeni ve girdi denetimi. Gerçek HTTP + PostgreSQL, sentetik veri. */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error('UYAP-BICIMLERI DB gate blocked: CI requires an approved TEST_DATABASE_URL.');
const describeDb = TEST_DB_URL ? describe : describe.skip;
const TAKIP = new Date('2026-02-01');

describeDb('UYAP biçimleri: içerik, neden ve girdi denetimi (HTTP + DB)', () => {
  jest.setTimeout(300_000);
  const suffix = randomUUID().slice(0, 8);
  const tenantId = `test-ci-uyapb-${suffix}`;
  let prisma: PrismaClient;
  let app: INestApplication;
  let adminId: string;
  let clientId: string;
  let debtorId: string;
  let sequence = 0;

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    const identity: CanActivate = {
      async canActivate(context: ExecutionContext) {
        const req = context.switchToHttp().getRequest();
        req.user = await prisma.user.findUnique({ where: { id: String(req.headers['x-test-user-id'] ?? '') }, include: { tenant: true } });
        if (!req.user) throw new UnauthorizedException();
        return true;
      },
    };
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }), StorageModule, ErrorLogModule, MetricsRegistryModule, CaseModule, TemplateEngineModule, UyapExportModule, UyapModule, DocumentModule],
    }).overrideGuard(JwtAuthGuard).useValue(identity).overrideGuard(AuthGuard('jwt')).useValue(identity).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    await prisma.tenant.create({ data: { id: tenantId, name: 'CI UYAPB', slug: tenantId } });
    await sentetikOranSatirlari(prisma, tenantId);
    adminId = (await prisma.user.create({ data: { tenantId, email: `uyapb-${suffix}@example.test`, name: 'Sentetik', surname: 'Yönetici', role: 'ADMIN' } })).id;
    await metinOnayla(prisma, tenantId, adminId);
    clientId = (await prisma.client.create({ data: { tenantId, type: 'COMPANY', companyName: 'Sentetik Alacaklı A.Ş.', displayName: 'Sentetik Alacaklı A.Ş.', vkn: '1234567890' } as never })).id;
    debtorId = (await prisma.debtor.create({ data: { tenantId, type: 'COMPANY', name: 'Sentetik Borçlu Ltd.' } as never })).id;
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
  const metin = (res: { body: unknown }) => (res.body as Buffer).toString('utf8');

  interface Kalem { amount: number; tur?: string; faizBasi?: string; faizSonu?: string; faizTuru?: 'TICARI'; cizelge?: object[]; aciklama?: string }
  /** Olağan dosya: kalem ile eski satır (Due) aynı değeri taşır ve birbirine bağlıdır. */
  async function dosya(kalemler: Kalem[], borclu = debtorId, ek: { currency?: string } & Record<string, unknown> = {}): Promise<string> {
    const { id: caseId } = await prisma.case.create({
      data: {
        tenantId, fileNumber: `UYB-${suffix}-${++sequence}`, type: 'GENERAL_EXECUTION', proceedingType: 'GENERAL_EXECUTION', currency: 'TRY', clientId,
        startDate: TAKIP, caseDate: TAKIP, interestType: 'YASAL', metadata: { interestTypeSource: 'REQUEST_EXPLICIT' }, ...ek,
      } as never,
    });
    await prisma.caseClient.create({ data: { caseId, clientId } });
    await prisma.caseDebtor.create({ data: { caseId, debtorId: borclu } });
    for (const { amount, tur = 'PRINCIPAL', faizBasi, faizSonu, faizTuru, cizelge, aciklama = 'Sentetik kalem' } of kalemler) {
      const gun = faizBasi ? new Date(faizBasi) : null;
      const faiz = { interestType: gun ? (faizTuru ?? 'YASAL') : null, interestTypeCode: gun ? (faizTuru ? 'COMMERCIAL_AVANS_3095_2_2' : 'LEGAL_3095') : null, interestStartDate: gun };
      const ortak = { currency: ek.currency ?? 'TRY', description: aciklama, dueDate: gun ?? TAKIP, amount };
      const due = await prisma.due.create({ data: { caseId, type: tur, ...ortak, ...faiz, accruesInterest: Boolean(gun) } as never });
      await prisma.claimItem.create({
        data: {
          tenantId, caseId, itemType: tur, originalAmount: amount, demandedAmount: amount, status: 'ACTIVE', ...ortak, ...faiz, metadata: { dueSync: { sourceDueId: due.id } },
          ...(gun ? { interestAccrualStatus: 'ACCRUES', interestStartDateProvenance: 'MANUAL_LAWYER_CONFIRMED', interestEndDate: faizSonu ? new Date(faizSonu) : undefined, interestRateSchedule: cizelge }
            : { interestAccrualStatus: 'NO_INTEREST', noInterestReason: 'Sentetik gerekçe', noInterestConfirmedById: adminId, noInterestConfirmedAt: TAKIP }),
        } as never,
      });
    }
    return caseId;
  }
  const udf = async (id: string, type = 'takip-talebi') => {
    const res = await get(`/template-engine/case/${id}/udf?type=${type}`);
    expect({ durum: res.status, kod: res.body.code }).toEqual({ durum: 200, kod: undefined });
    const bolum = (ad: string) => res.body.content.sections.find((s: { type: string }) => s.type === ad)?.data;
    return { kalemler: bolum('CLAIMS').claimItems as Array<Record<string, any>>, toplam: bolum('CLAIMS').totals, faiz: bolum('INTEREST')?.interestInfo };
  };

  it('D08-01: kayıtta görünmeyen kontrol karakteri Word ve XML dosyasını bozmaz', async () => {
    const res = await post('/debtors', { type: 'COMPANY', forceCreate: true, companyName: 'Sentetik\u0001 Bozuk\u000bUnvan Ltd' });
    expect(res.status).toBe(201);
    const bozuk = (res.body.debtor ?? res.body.data ?? res.body).id;
    const id = await dosya([{ amount: 777.43, aciklama: 'Sentetik\u0002 fatura\ufffe' }], bozuk);
    for (const type of ['takip-talebi', 'odeme-emri']) {
      const word = await get(`/template-engine/case/${id}/word?type=${type}`).responseType('blob');
      const kayitliWord = await post(`/template-engine/cases/${id}/documents/docx?type=${type}`).responseType('blob');
      const xml = await get(`/template-engine/case/${id}/xml?type=${type}`).responseType('blob');
      const kayitliXml = await post(`/template-engine/cases/${id}/documents/xml?type=${type}`).responseType('blob');
      const govde = (r: { body: unknown }) => new AdmZip(r.body as Buffer).getEntry('word/document.xml')!.getData().toString('utf8');
      for (const [ad, text] of Object.entries({ word: govde(word), kayitliWord: govde(kayitliWord), xml: metin(xml), kayitliXml: metin(kayitliXml) })) {
        // eslint-disable-next-line no-control-regex
        expect({ type, ad, gecerli: Boolean(create(text).root()), bozuk: /[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/.test(text), unvan: text.includes('Sentetik Bozuk Unvan Ltd') })
          .toEqual({ type, ad, gecerli: true, bozuk: false, unvan: true });
      }
    }
  });

  it('D08-Y1: kaydedilmemiş taslakta da kontrol karakteri Word ve XML dosyasını bozmaz', async () => {
    const K = 'Sentetik\u0001 Bozuk\u000bUnvan\ufffe';
    const taslak = {
      fileNumber: 'T-1', executionPath: 'HACIZ', caseType: 'ILAMSIZ', subCategory: 'GENEL', filingDate: '2026-02-01', executionOffice: { name: `Daire ${K}`, city: 'Ankara' },
      creditors: [{ type: 'COMPANY', name: `Alacaklı ${K}`, address: K }], lawyers: [], debtors: [{ type: 'COMPANY', name: `Borçlu ${K}`, address: K }],
      claimItems: [{ type: 'PRINCIPAL', description: K, amount: 777.43, currency: 'TRY' }], totals: { principal: 777.43, interest: 0, fees: 0, total: 777.43, currency: 'TRY' },
      interestInfo: { type: 'YASAL', description: '', variableRate: true, demanded: true },
    };
    for (const bicim of ['word', 'xml']) {
      const res = await post(`/template-engine/takip-talebi/${bicim}`, taslak).responseType('blob');
      expect({ bicim, durum: res.status }).toEqual({ bicim, durum: 201 });
      const text = bicim === 'word' ? new AdmZip(res.body as Buffer).getEntry('word/document.xml')!.getData().toString('utf8') : metin(res);
      // eslint-disable-next-line no-control-regex
      expect({ bicim, bozuk: /[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/.test(text), alacakli: text.includes('Alacaklı Sentetik Bozuk Unvan'), borclu: text.includes('Borçlu Sentetik Bozuk Unvan') }).toEqual({ bicim, bozuk: false, alacakli: true, borclu: true });
      expect(create(text).root()).toBeTruthy();
    }
    // Dosya adı da istemci metnidir: kontrol karakteri yanıt başlığını bozup 500 vermemeli
    for (const bicim of ['download', 'word', 'pdf', 'xml']) {
      const res = await post(`/template-engine/takip-talebi/${bicim}`, { ...taslak, fileNumber: 'T\u0001-ş/1' }).responseType('blob');
      expect({ bicim, durum: res.status }).toEqual({ bicim, durum: 201 });
    }
  });

  it('D08-02: işlemiş faiz ayrı satırsa UDF ve XML asıl alacağın faizini takip gününden yazar', async () => {
    const id = await dosya([{ amount: 10_000, faizBasi: '2025-06-01' }]);
    for (const type of ['takip-talebi', 'odeme-emri']) {
      const { kalemler, toplam, faiz } = await udf(id, type);
      expect(kalemler.map(({ type: tur, interestStartDate }) => [tur, interestStartDate])).toEqual([['PRINCIPAL', '2026-02-01'], ['INTEREST', undefined]]);
      expect(toplam.interest).toBeGreaterThan(0);
      expect(faiz).toMatchObject({ accrual: 'ACCRUES', startDate: '2026-02-01' });
      const xml = metin(await get(`/template-engine/case/${id}/xml?type=${type}`).responseType('blob'));
      expect(xml.match(/<InterestStartDate>.*?<\/InterestStartDate>/g)).toEqual(['<InterestStartDate>2026-02-01</InterestStartDate>']);
      expect(xml.match(/<StartDate[^>]*>.*?<\/StartDate>/g)).toEqual(['<StartDate>2026-02-01</StartDate>']);
      expect(xml).not.toContain('2025-06-01</InterestStartDate>');
    }
  });

  it('D08-02: işlemiş faiz önceden kalem olarak yazılmışsa da aynı dönem ikinci kez istenmez; takipten sonraki gün korunur', async () => {
    const kayitli = await dosya([{ amount: 10_000, faizBasi: '2025-06-01' }, { amount: 777.43, tur: 'INTEREST' }]);
    expect((await udf(kayitli)).kalemler.map(({ type, amount, interestStartDate }) => [type, amount, interestStartDate])).toEqual([['PRINCIPAL', 10_000, '2026-02-01'], ['INTEREST', 777.43, undefined]]);

    const sonraki = await dosya([{ amount: 1_000, faizBasi: '2026-03-15' }]);
    const { kalemler, faiz } = await udf(sonraki);
    expect([kalemler[0].interestStartDate, faiz.startDates]).toEqual(['2026-03-15', [{ amount: 1_000, currency: 'TRY', date: '2026-03-15' }]]);
  });

  it('kayıtlı takip öncesi faizin dönemi takip talebi, ödeme emri ve UYAP satırında aynıdır; metin onayı aynen geçerli kalır', async () => {
    const id = await dosya([{ amount: 10_000, faizBasi: '2026-02-01' }, { amount: 777.43, tur: 'INTEREST', aciklama: 'Takip Öncesi Faiz' }]);
    const donem = { interestStartDate: new Date('2025-11-15'), interestEndDate: new Date('2026-02-01'), dueDate: new Date('2026-01-31') };
    await prisma.claimItem.updateMany({ where: { caseId: id, itemType: 'INTEREST' }, data: { ...donem, itemType: 'PRE_INTEREST' } });
    await prisma.due.updateMany({ where: { caseId: id, type: 'INTEREST' }, data: donem });
    const govde = async (yol: string) => {
      const res = await get(yol).responseType('blob');
      const ham = res.body as Buffer;
      const text = ham.subarray(0, 4).toString('latin1') === '%PDF' ? readableDocumentText(ham) : ham.subarray(0, 2).toString('latin1') === 'PK' ? Array.from(new AdmZip(ham).readAsText('word/document.xml').matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g), (m) => m[1]).join('') : ham.toString('utf8');
      return { durum: res.status, text: text.replace(/\s+/g, '') };
    };
    const yollar = ['takip-talebi', 'odeme-emri'].flatMap((tur) => [`/template-engine/${tur}/case/${id}`, ...['pdf', 'word', 'xml', 'udf'].map((bicim) => `/template-engine/case/${id}/${bicim}?type=${tur}`)]);
    for (const yol of yollar) {
      const { durum, text } = await govde(yol);
      expect({ yol, durum, donem: text.includes('TakipÖncesiFaiz(15.11.2025-01.02.2026)'), vade: /31\.01\.2026|2026-01-31/.test(text) }).toEqual({ yol, durum: 200, donem: true, vade: false });
    }
    const kayit = await prisma.case.findUniqueOrThrow({ where: { id }, include: { claimItems: true, dues: true } });
    const uyap = (app.get(UyapXmlService, { strict: false }) as any).buildAlacakKalemleri(kayit).map((kalem: { aciklama: string }) => kalem.aciklama);
    expect(uyap).toContain('Takip Öncesi Faiz (15.11.2025 - 01.02.2026)');

    // Dönem onaya bağlı metnin parçası değildir: onay yukarıda düşmedi; resmî ihtarın onayı geri alınınca yalnız ödeme emri durur
    await geriAl(DOCUMENT_TEXT_KEYS.filter(isOfficialTextKey), async () => {
      expect((await get(`/template-engine/takip-talebi/case/${id}`)).status).toBe(200);
      const emir = await get(`/template-engine/odeme-emri/case/${id}`);
      expect([emir.status, /onay/i.test(emir.body.message)]).toEqual([400, true]);
    });
  });

  it('işlemiş faizin açıklaması kayıttan başka bir başlangıç söylüyorsa bütün belgeler ve UYAP çıktıları nedeniyle durur; düzeltilince gün bir kez yazılır', async () => {
    const aciklama = 'İşlemiş faiz (01.10.2025 tarihinden itibaren)';
    const id = await dosya([{ amount: 10_000, faizBasi: '2026-02-01' }, { amount: 777.43, tur: 'INTEREST', aciklama }]);
    // Saatli eski kayıt: 14.11.2025 21:30 UTC, Türkiye'de 15.11.2025 günüdür
    const donem = { interestStartDate: new Date('2025-11-14T21:30:00.000Z'), interestEndDate: new Date('2026-01-31T21:30:00.000Z') };
    await prisma.claimItem.updateMany({ where: { caseId: id, itemType: 'INTEREST' }, data: donem });
    await prisma.due.updateMany({ where: { caseId: id, type: 'INTEREST' }, data: donem });
    const belgeYollari = ['takip-talebi', 'odeme-emri'].flatMap((tur) => [`/template-engine/${tur}/case/${id}`, ...['pdf', 'word', 'xml', 'udf'].map((bicim) => `/template-engine/case/${id}/${bicim}?type=${tur}`)]);
    const durma = async (yol: string) => {
      const res = await get(yol);
      return { yol, durum: res.status, neden: /01\.10\.2025.*15\.11\.2025/.test(JSON.stringify(res.body)) };
    };
    for (const yol of [...belgeYollari, `/uyap/xml/case/${id}`]) expect(await durma(yol)).toEqual({ yol, durum: 400, neden: true });
    expect(await durma(`/uyap-export/validate/${id}`)).toMatchObject({ neden: true });

    const duzeltilmis = { description: 'İşlemiş faiz (15.11.2025 tarihinden itibaren)' };
    await prisma.claimItem.updateMany({ where: { caseId: id, itemType: 'INTEREST' }, data: duzeltilmis });
    await prisma.due.updateMany({ where: { caseId: id, type: 'INTEREST' }, data: duzeltilmis });
    for (const yol of belgeYollari.filter((y) => !/pdf|word/.test(y))) {
      const res = await get(yol).responseType('blob');
      const text = (res.body as Buffer).toString('utf8');
      expect({ yol, durum: res.status, satir: text.includes('İşlemiş faiz (15.11.2025 tarihinden itibaren) (bitiş: 01.02.2026)'), utcGunu: /14\.11\.2025|2025-11-14/.test(text) }).toEqual({ yol, durum: 200, satir: true, utcGunu: false });
    }
  });

  it('D08-03: .udf dosyası verilmez; faiz dosyasının kendi engeli önce söylenir, iz ve hesap kaydı kalmaz', async () => {
    const id = await dosya([{ amount: 777.43, faizBasi: '2026-02-01' }]);
    for (const type of ['takip-talebi', 'odeme-emri']) {
      const res = await get(`/template-engine/case/${id}/udf/download?type=${type}`);
      expect({ durum: res.status, kod: res.body.code, ileti: res.body.message, ek: res.headers['content-disposition'] }).toEqual({ durum: 400, kod: KAPI, ileti: KAPI_ILETISI, ek: undefined });
    }
    expect(await prisma.interestCalculationRecord.count({ where: { tenantId, caseId: id } })).toBe(0);
    expect(await prisma.auditLog.count({ where: { tenantId, entityId: id } })).toBe(0);
    expect((await get(`/template-engine/case/${await dosya([])}/udf/download`)).body.code).not.toBe(KAPI);
    expect((await get('/template-engine/case/olmayan-dosya/udf/download')).status).toBe(404);
  });

  it('D08-04: metinleri onaylı karma dosyada neden onay değil, UYAP biçiminin ayrımı taşıyamamasıdır', async () => {
    const id = await dosya([{ amount: 1_000, faizBasi: '2026-02-01' }, { amount: 2_000 }]);
    expect((await get(`/template-engine/takip-talebi/case/${id}`)).status).toBe(200);
    for (const path of [`/template-engine/case/${id}/udf`, `/template-engine/case/${id}/xml`, `/uyap/xml/case/${id}`, `/uyap/xml/case/${id}/download`]) {
      const { status, body } = await get(path);
      expect({ path, status, kod: body.code, onay: /onaylanmad/.test(body.message), bicim: /UYAP biçimi/.test(body.message) }).toEqual({ path, status: 400, kod: 'KARMA_FAIZ_UYAP_BICIMI', onay: false, bicim: true });
    }
    expect((await get(`/uyap-export/validate/${id}`)).body.errors).toEqual([expect.stringMatching(/UYAP biçimi/), KAPI_ILETISI]);
  });

  const geriAl = async (metinler: DocumentTextKey[], islem: () => Promise<void>) => {
    await metinOnayiniGeriAl(prisma, tenantId, adminId, ...metinler);
    try {
      await islem();
    } finally {
      await new Promise((resolve) => setTimeout(resolve, 20)); // geri alma kaydı 1 ms ileri günlüdür
      await metinOnayla(prisma, tenantId, adminId, ...metinler);
    }
  };
  const uyapYollari = (id: string) => [`/template-engine/case/${id}/udf`, `/template-engine/case/${id}/xml`, `/template-engine/case/${id}/xml?type=odeme-emri`, `/uyap/xml/case/${id}`];

  it('D08-Y2: karma metinlerden dosyanın kullanacağı onaysızsa UYAP biçimi de onu söyler; öteki onaysızsa neden biçimdir', async () => {
    const iki = await dosya([{ amount: 1_000, faizBasi: '2026-02-01' }, { amount: 2_000 }]);
    const uc = await dosya([{ amount: 1_000, faizBasi: '2026-02-01' }, { amount: 3_000, faizBasi: '2026-02-01', faizTuru: 'TICARI' }, { amount: 2_000 }]);
    for (const [onaysiz, bekleyen, oteki] of [['FAIZ_KARMA', iki, uc], ['FAIZ_KALEM_KALEM', uc, iki]] as const) {
      await geriAl([onaysiz], async () => {
        for (const path of uyapYollari(bekleyen)) {
          const { status, body } = await get(path);
          expect({ onaysiz, path, status, kod: body.code }).toEqual({ onaysiz, path, status: 400, kod: 'FAIZ_METNI_ONAY_BEKLIYOR' });
        }
        expect((await get(`/template-engine/takip-talebi/case/${bekleyen}`)).body.code).toBe('FAIZ_METNI_ONAY_BEKLIYOR');
        expect((await get(`/template-engine/takip-talebi/case/${oteki}`)).status).toBe(200);
        for (const path of uyapYollari(oteki)) expect({ onaysiz, path, kod: (await get(path)).body.code }).toEqual({ onaysiz, path, kod: 'KARMA_FAIZ_UYAP_BICIMI' });
      });
    }
    // Ödeme emrinin ihtarı onaysızken "Word ya da PDF olarak alabilirsiniz" denmez
    await geriAl(['ODEME_EMRI_ILAMSIZ'], async () => {
      const [emir, talep] = [await get(`/template-engine/case/${iki}/xml?type=odeme-emri`), await get(`/template-engine/case/${iki}/xml`)];
      expect([emir.body.code, talep.body.code]).toEqual(['RESMI_METIN_ONAY_BEKLIYOR', 'KARMA_FAIZ_UYAP_BICIMI']);
    });
  });

  it('D08-Y3: çevrilen döviz ve bitiş günlü faizde metin onaylıysa neden UYAP biçimidir; onaysızsa onaydır', async () => {
    const usd = [{ kind: 'DOVIZ_BANKA', currency: 'USD', validFrom: '2025-01-01', validTo: '2026-12-31', annualRatePercent: 3.65, sourceReference: 'Sentetik banka yazısı 1' }];
    // 1.000 USD x %3,65 x 31 / 365 = 3,10; 1.003,10 x 40 = 40.124
    const doviz = await dosya([{ amount: 1_000, faizBasi: '2026-01-01', cizelge: usd }], debtorId, {
      currency: 'USD', fxClaimForm: 'TAKIP_TARIHI_KURU', fxRate: 40, exchangeDate: TAKIP, fxRateType: 'EFEKTIF_SATIS', fxRateSource: 'Sentetik bülten', fxTlEquivalent: 40_124,
    });
    const bitisli = await dosya([{ amount: 1_000, faizBasi: '2026-02-01', faizSonu: '2026-12-01' }]);
    for (const [id, kod, onay] of [[doviz, 'DOVIZ_TAKIP_ONCESI_FAIZ', 'DOVIZ_TL_IKI_DONEM'], [bitisli, 'FAIZ_BITIS_GUNU_YAZILAMIYOR', 'FAIZ_BITIS_GUNU']] as const) {
      const talep = await get(`/template-engine/takip-talebi/case/${id}`);
      expect({ kod, durum: talep.status, neden: talep.body.message }).toEqual({ kod, durum: 200, neden: undefined });
      for (const path of uyapYollari(id)) {
        const { status, body } = await get(path);
        expect({ path, status, kod: body.code, onay: /onay/.test(body.message), bicim: /UYAP biçimi/.test(body.message), bekleyen: body.onayBekleyenMetinler })
          .toEqual({ path, status: 400, kod, onay: false, bicim: true, bekleyen: undefined });
      }
      expect({ kod, hatalar: (await get(`/uyap-export/validate/${id}`)).body.errors }).toEqual({ kod, hatalar: [expect.stringMatching(/UYAP biçimi/), KAPI_ILETISI] });
      await geriAl([onay], async () => {
        for (const path of uyapYollari(id)) {
          const { status, body } = await get(path);
          expect({ path, status, kod: body.code, onay: /onay/.test(body.message) }).toEqual({ path, status: 400, kod, onay: true });
        }
      });
    }
    // Bitiş gününü kalem kalem cümlesi yazar: yalnız o onaysızsa Word ve PDF de çıkmaz
    await geriAl(['FAIZ_KALEM_KALEM'], async () => {
      for (const path of [...uyapYollari(bitisli), `/template-engine/takip-talebi/case/${bitisli}`]) expect({ path, kod: (await get(path)).body.code }).toEqual({ path, kod: 'FAIZ_METNI_ONAY_BEKLIYOR' });
    });
  });

  it('D08-Y4: merkezi belge ucu tanımadığı biçimi 400 ve açıklamayla geri çevirir; kayıt oluşmaz', async () => {
    const id = await dosya([{ amount: 777.43 }]);
    for (const bicim of ['udf', 'txt', 'yok', 'constructor']) {
      const res = await post(`/template-engine/cases/${id}/documents/${bicim}`);
      expect({ bicim, durum: res.status, ileti: String(res.body.message) }).toEqual({ bicim, durum: 400, ileti: expect.stringMatching(/PDF, Word \(docx\) ya da XML/) });
    }
    expect(await prisma.documentArtifact.count({ where: { tenantId, caseId: id } })).toBe(0);
    for (const bicim of ['docx', 'PDF', 'xml']) expect({ bicim, durum: (await post(`/template-engine/cases/${id}/documents/${bicim}`)).status }).toEqual({ bicim, durum: 201 });
  });

  it('D08-05: eski UYAP XML ucu, faiz istemeyen dosyada faiz farkından söz etmez', async () => {
    const faizsiz = await get(`/documents/case/${await dosya([{ amount: 777.43 }])}/uyap-xml`);
    expect([faizsiz.status, faizsiz.body.code, faizsiz.body.message]).toEqual([400, KAPI, KAPI_ILETISI]);
    const faizli = await get(`/documents/case/${await dosya([{ amount: 777.43, faizBasi: '2026-02-01' }])}/uyap-xml`);
    expect([faizli.status, faizli.body.code]).toEqual([400, 'UYAP_TAKIP_TALEBI_FAIZ_FARKI']);
  });

  it('D08-06: geçersiz girdi 400 ve açıklamayla döner', async () => {
    for (const body of [{}, { xml: 5 }, { xml: '  ' }, { xml: null }]) {
      const res = await post('/uyap/xml/validate', body);
      expect({ body, durum: res.status, ileti: String(res.body.message) }).toEqual({ body, durum: 400, ileti: expect.stringMatching(/XML metni/) });
    }
    expect((await post('/uyap/xml/validate', { xml: '<x/>' })).status).toBe(201);
    for (const limit of ['abc', '-1', '0', '1.5', '10x', '1001']) {
      const res = await get(`/uyap-export/exportable?limit=${limit}`);
      expect({ limit, durum: res.status, ileti: String(res.body.message) }).toEqual({ limit, durum: 400, ileti: expect.stringMatching(/1 ile 1000/) });
    }
    expect((await get('/uyap-export/exportable?limit=1')).body.cases).toHaveLength(1);
    expect((await get('/uyap-export/exportable')).status).toBe(200);
  });

  it('D08-07: toplu istekte aynı dosya iki kez seçilirse bir kez işlenir; olmayan dosya yine söylenir', async () => {
    const id = await dosya([{ amount: 777.43 }]);
    const tek = await post('/uyap-export/batch', { caseIds: [id] });
    const iki = await post('/uyap-export/batch', { caseIds: [id, id] });
    expect([iki.status, iki.body]).toEqual([tek.status, tek.body]);
    const indir = await post('/uyap-export/batch/download', { caseIds: [id, id] });
    expect([indir.status, indir.body.code]).toEqual([400, KAPI]);
    expect((await post('/uyap-export/batch', { caseIds: [id, id, 'olmayan'] })).body.message).toBe('1 dosya bulunamadı veya erişim yetkiniz yok');
  });
});

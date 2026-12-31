// CaseModule grafiği `pdf-poppler`'ı yükler; paket Linux'ta yükleme anında process.exit(1) verir (CI emsali).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import * as AdmZip from 'adm-zip';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import * as request from 'supertest';
import { metinOnayiniGeriAl, metinOnayla } from '../../../../test/belge-metni-onayi';
import { appointFinanceManager, grantClientFinance } from '../../../../test/finance-access';
import { buildScopeApp } from '../../../../test/p3-scope-world';
import { SENTETIK_DOGRULAMA, SENTETIK_ORAN_SONU } from '../../../../test/sentetik-oran-satirlari';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { CaseModule } from '../../case/case.module';
import { UyapExportModule } from '../../uyap-export/uyap-export.module';
import { DocumentModule } from '../../document/document.module';
import { PREVIEW_MARK } from '../approval-preview';
import { DOCUMENT_TEXT_KEYS } from '../document-text-registry';
import { TemplateEngineModule } from '../template-engine.module';
import { extractPdfText, stripWhitespace } from './pdf-text-extract';

/**
 * Belge metni onayı ve onaya bağlı faiz cümleleri (owner kararları 31.12.2026, sorular 6-B, 11, 12-A, 19-A, 20-B, 43). Gerçek HTTP, tek
 * kullanımlık PostgreSQL; kişiler, tutarlar, kur ve oranlar sentetiktir. `BELGE_ORNEK_DIZINI` verilirse ön izlemeler oraya yazılır.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error('BELGE-METNI-ONAYI DB gate blocked: CI requires an approved TEST_DATABASE_URL.');
const describeDb = TEST_DB_URL ? describe : describe.skip;
const FILED = '2026-08-15';
const BEKLIYOR = 'FAIZ_METNI_ONAY_BEKLIYOR';

describeDb('Belge metni onayı (gerçek HTTP + PostgreSQL)', () => {
  jest.setTimeout(300_000);
  let db: PrismaClient;
  let app: INestApplication;
  const suffix = randomUUID().slice(0, 8);
  const tenantId = `test-metin-a-${suffix}`;
  const other = `test-metin-b-${suffix}`;
  const user = {} as Record<'sahip' | 'yonetici' | 'baska', string>;
  let clientId: string;
  let debtorId: string;
  let seq = 0;
  const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
  const get = (path: string, who: keyof typeof user = 'sahip') => request(app.getHttpServer()).get(path).set('x-test-user-id', user[who]);
  const post = (path: string, body: object, who: keyof typeof user = 'sahip') => request(app.getHttpServer()).post(path).set('x-test-user-id', user[who]).send(body);
  const bodyOf = (res: { body: unknown }): Record<string, any> => (Buffer.isBuffer(res.body) ? (res.body.subarray(0, 1).toString() === '{' ? JSON.parse(res.body.toString('utf8')) : {}) : (res.body as Record<string, any>));

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await db.$connect();
    app = await buildScopeApp(() => db, [CaseModule, TemplateEngineModule, DocumentModule, UyapExportModule]);
    for (const id of [tenantId, other]) await db.tenant.create({ data: { id, name: id, slug: id } });
    const officeId = (await db.office.create({ data: { tenantId, name: 'Sentetik ofis' } })).id;
    const mkUser = async (name: string, tenant: string) => (await db.user.create({ data: { tenantId: tenant, email: `${name}-${suffix}@example.test`, name: 'Sentetik', surname: name, role: 'ADMIN' } })).id;
    Object.assign(user, { sahip: await mkUser('sahip', tenantId), yonetici: await mkUser('yonetici', tenantId), baska: await mkUser('baska', other) });
    clientId = (await db.client.create({ data: { tenantId, type: 'COMPANY', companyName: 'Sentetik Alacaklı A.Ş.', displayName: 'Sentetik Alacaklı A.Ş.', vkn: '1234567890' } as never })).id;
    debtorId = (await db.debtor.create({ data: { tenantId, type: 'COMPANY', name: 'Sentetik Borçlu Ltd.' } as never })).id;
    await appointFinanceManager(db, tenantId, user.sahip);
    await appointFinanceManager(db, other, user.baska);
    await grantClientFinance(db, tenantId, user.sahip, clientId);
    await grantClientFinance(db, tenantId, user.yonetici, clientId);
    const rate = (interestType: string, annualRate: number, from: string, to: string | null) => db.rateSchedule.create({
      data: { ...SENTETIK_DOGRULAMA, tenantId: officeId, interestType, annualRate, validFrom: day(from), validTo: to ? day(to) : SENTETIK_ORAN_SONU, source: 'TCMB', sourceRef: 'sentetik test orani', versionHash: `metin-${suffix}-${interestType}-${from}` },
    });
    await rate('LEGAL_3095', 0.24, '2024-06-01', '2026-07-30');
    await rate('LEGAL_3095', 0.31, '2026-07-31', null);
    await rate('COMMERCIAL_AVANS_3095_2_2', 0.3975, '2024-06-01', null);
  });

  afterAll(async () => {
    await app?.close();
    await db.tenant.deleteMany({ where: { id: { in: [tenantId, other] } } }).catch(() => undefined);
    await db.$disconnect();
  });
  afterEach(() => metinOnayiniGeriAl(db, tenantId, user.sahip));

  type Item = { amount: number; ad: string; code?: string; rate?: number; start?: string; end?: string; schedule?: unknown; itemType?: string; faizsiz?: boolean };
  async function mkCase(items: Item[], extra: Record<string, unknown> = {}, senet?: 'SENET' | 'CEK'): Promise<string> {
    const created = await db.case.create({
      data: {
        tenantId, clientId, fileNumber: `METIN-${++seq}-${suffix}`, type: 'GENERAL_EXECUTION', currency: 'TRY', interestType: 'YASAL', metadata: { interestTypeSource: 'REQUEST_EXPLICIT' },
        caseDate: day(FILED), startDate: day(FILED), ...extra,
      } as never,
    });
    if (extra.proceedingType === 'JUDGMENT_ENFORCEMENT') {
      await db.caseJudgment.create({ data: { tenantId, caseId: created.id, courtName: 'Sentetik 1. Asliye Hukuk Mahkemesi', caseNo: '2025/101', decisionNo: '2026/202', decisionDate: day('2026-01-20'), judgmentSummary: 'Sentetik hüküm özeti' } as never });
    }
    if (senet) await db.caseInstrument.create({ data: { tenantId, caseId: created.id, instrumentType: senet, serialNo: 'SNT-1', issueDate: day('2026-07-05'), maturityDate: day('2026-08-05'), amount: items[0].amount, currency: 'TRY' } as never });
    await db.caseClient.create({ data: { caseId: created.id, clientId } as never });
    await db.caseDebtor.create({ data: { caseId: created.id, debtorId, role: 'ASIL_BORCLU' } as never });
    for (const { amount, ad, code = 'LEGAL_3095', rate, start = FILED, end, schedule, itemType = 'PRINCIPAL', faizsiz } of items) {
      await db.claimItem.create({
        data: {
          tenantId, caseId: created.id, itemType, status: 'ACTIVE', originalAmount: amount, demandedAmount: amount, amount, currency: (extra.currency as string) ?? 'TRY', description: ad, dueDate: day(start),
          ...(faizsiz
            ? { interestAccrualStatus: 'NO_INTEREST', noInterestReason: 'sentetik', noInterestConfirmedById: user.sahip, noInterestConfirmedAt: new Date() }
            : { interestAccrualStatus: 'ACCRUES', interestTypeCode: code, interestRate: rate, interestRateSchedule: schedule, interestStartDate: day(start), interestEndDate: end ? day(end) : undefined, interestStartDateProvenance: 'MANUAL_LAWYER_CONFIRMED' }),
        } as never,
      });
    }
    return created.id;
  }

  const takip = (id: string) => get(`/template-engine/takip-talebi/case/${id}`);
  const taslak = (id: string, format: 'pdf' | 'docx', type = 'takip-talebi', who: keyof typeof user = 'sahip') => get(`/template-engine/case/${id}/onay-taslagi?type=${type}&format=${format}`, who).responseType('blob');
  const wordText = (file: Buffer) => new AdmZip(file).readAsText('word/document.xml').split(/<[^>]*>/).join('');
  const readable = (file: Buffer) => stripWhitespace(file.subarray(0, 4).toString('latin1') === '%PDF' ? extractPdfText(file).text : wordText(file));
  const waitingFor = (body: Record<string, any>) => ({ code: body.code, bekleyen: (body.onayBekleyenMetinler ?? []).map((row: { anahtar: string }) => row.anahtar) });
  const save = (name: string, file: Buffer) => {
    if (!process.env.BELGE_ORNEK_DIZINI) return;
    mkdirSync(process.env.BELGE_ORNEK_DIZINI, { recursive: true });
    writeFileSync(`${process.env.BELGE_ORNEK_DIZINI}/${name}`, file);
  };

  describe('onayı kim, neye verir', () => {
    const karar = (key: string, body: object, who: keyof typeof user = 'sahip') => post(`/document-texts/${key}/karar`, body, who);
    const metin = async (key: string, who: keyof typeof user = 'sahip') => (await get('/document-texts', who)).body.metinler.find((row: { anahtar: string }) => row.anahtar === key);

    it('liste bütün metinleri belgeye gireceği harflerle ve onaysız gösterir', async () => {
      const { body } = await get('/document-texts');
      expect(body.kararVerebilir).toBe(true);
      expect(body.metinler.map((row: any) => [row.anahtar, row.durum])).toEqual(DOCUMENT_TEXT_KEYS.map((key) => [key, 'ONAY_BEKLIYOR']));
      for (const row of body.metinler) expect(row.ornek).toMatch(/777,43|49,32|61,17/);
      expect((await get('/document-texts', 'yonetici')).body.kararVerebilir).toBe(false);
    });

    it('yalnız mali yetki sahibi karar verir; yönetici olmak yetmez, kayıt oluşmaz', async () => {
      const { surum, ozet } = await metin('FAIZ_KARMA');
      const once = await db.documentTextApproval.count({ where: { tenantId } });
      const res = await karar('FAIZ_KARMA', { surum, ozet, karar: 'ONAY' }, 'yonetici');
      expect([res.status, res.body.code]).toEqual([403, 'BELGE_METNI_ONAY_YETKISI_YOK']);
      expect(await db.documentTextApproval.count({ where: { tenantId } })).toBe(once);
    });

    it('onay tek metne ve ekranda görülen sürüme verilir; geri alınınca düşer; geçmiş ve denetim izi kalır; öteki büroya geçmez', async () => {
      const { surum, ozet } = await metin('FAIZ_KARMA');
      for (const eski of [{ surum, ozet: 'baska' }, { surum: '2020-01-01.1', ozet }]) {
        const res = await karar('FAIZ_KARMA', { ...eski, karar: 'ONAY' });
        expect([res.status, res.body.code]).toEqual([409, 'BELGE_METNI_DEGISTI']);
      }
      expect((await karar('FAIZ_KARMA', { surum, ozet, karar: 'GERI_ALMA' })).body.code).toBe('BELGE_METNI_KARARI_AYNI');
      const onay = await karar('FAIZ_KARMA', { surum, ozet, karar: 'ONAY', not: 'uygundur' });
      expect(onay.status).toBe(201);
      expect(onay.body.metinler.filter((row: any) => row.durum === 'ONAYLI').map((row: any) => row.anahtar)).toEqual(['FAIZ_KARMA']);
      expect((await karar('FAIZ_KARMA', { surum, ozet, karar: 'ONAY' })).status).toBe(409);
      expect((await metin('FAIZ_KARMA', 'baska')).durum).toBe('ONAY_BEKLIYOR');
      expect((await karar('FAIZ_KARMA', { surum, ozet, karar: 'GERI_ALMA' })).status).toBe(201);
      const son = await metin('FAIZ_KARMA');
      expect(son.durum).toBe('ONAY_BEKLIYOR');
      expect(son.gecmis.slice(0, 2).map((row: any) => [row.karar, row.kim, row.not])).toEqual([['GERI_ALMA', 'Sentetik sahip', null], ['ONAY', 'Sentetik sahip', 'uygundur']]);
      expect(await db.auditLog.count({ where: { tenantId, action: { in: ['DOCUMENT_TEXT_APPROVED', 'DOCUMENT_TEXT_APPROVAL_REVOKED'] } } })).toBe(2);
      expect((await karar('YOK', { surum, ozet, karar: 'ONAY' })).status).toBe(404);
    });

    it('metin değişirse eski onay geçmez; kayıt değiştirilemez, silinemez, başka büronun hesabıyla yazılamaz', async () => {
      const id = await mkCase([{ amount: 777.43, ad: 'A' }, { amount: 61.17, ad: 'B', code: 'CONTRACTUAL', rate: 36.5 }]);
      const { surum } = await metin('FAIZ_KALEM_KALEM');
      const row = { tenantId, textKey: 'FAIZ_KALEM_KALEM', version: surum, digest: 'onceki-metnin-ozeti', decision: 'ONAY', fullText: 'önceki metin', decidedById: user.sahip };
      const { id: rowId } = await db.documentTextApproval.create({ data: { ...row, createdAt: new Date(Date.now() + 5) } });
      expect((await metin('FAIZ_KALEM_KALEM')).durum).toBe('METIN_DEGISTI');
      expect(waitingFor((await takip(id)).body)).toEqual({ code: BEKLIYOR, bekleyen: ['FAIZ_KALEM_KALEM'] });
      await expect(db.documentTextApproval.update({ where: { id: rowId }, data: { note: 'x' } })).rejects.toThrow(/immutable/);
      await expect(db.documentTextApproval.delete({ where: { id: rowId } })).rejects.toThrow(/cannot be deleted/);
      await expect(db.$executeRawUnsafe('TRUNCATE "DocumentTextApproval"')).rejects.toThrow(/cannot be truncated/);
      await expect(db.documentTextApproval.create({ data: { ...row, decidedById: user.baska } })).rejects.toThrow(/must belong/);
      await expect(db.documentTextApproval.create({ data: { ...row, decision: 'BELKI' } })).rejects.toThrow();
    });
  });

  /** USD örneği: 1.000 USD, 92 gün, %3,65 = 9,20 USD işlemiş döviz faizi; toplam 1.009,20 x 41,25 = 41.629,50 TL. */
  const USD = [{ kind: 'DOVIZ_BANKA', currency: 'USD', validFrom: '2026-01-01', validTo: '2026-12-31', annualRatePercent: 3.65, sourceReference: 'Sentetik banka yazısı 1' }];
  const CEVRILEN = { currency: 'USD', fxClaimForm: 'TAKIP_TARIHI_KURU', fxRate: 41.25, exchangeDate: day(FILED), fxRateType: 'EFEKTIF_SATIS', fxRateSource: 'Sentetik bülten 1', fxTlEquivalent: 41_629.5 };

  interface Senaryo { ad: string; items: Item[]; senet?: 'SENET' | 'CEK'; extra?: Record<string, unknown>; code?: string; bekleyen: string[]; yazar: string[]; yazmaz?: string[] }
  const senaryolar: Senaryo[] = [
    {
      ad: 'S11-ilamsiz-masrafli', items: [{ amount: 777.43, ad: 'Cari hesap alacağı' }, { amount: 61.17, ad: 'İhtarname masrafı', itemType: 'EXPENSE', faizsiz: true }],
      code: 'KARMA_FAIZ_METNI_ONAY_BEKLIYOR', bekleyen: ['FAIZ_KARMA'],
      yazar: ['yalnız 777,43 TL tutarındaki kısmına (Asıl Alacak) takip tarihinden itibaren', 'Kalan 61,17 TL (Masraf) için faiz istenmemektedir.'],
    },
    {
      ad: 'S11-islemis-faizli-masrafli', items: [{ amount: 777.43, ad: 'Cari hesap alacağı', start: '2026-08-05' }, { amount: 61.17, ad: 'İhtarname masrafı', itemType: 'EXPENSE', faizsiz: true }],
      code: 'KARMA_FAIZ_METNI_ONAY_BEKLIYOR', bekleyen: ['FAIZ_KARMA'],
      // 777,43 x %31 x 10 / 365 = 6,60; faizsiz kısım 61,17 + 6,60
      yazar: ['6,60 TL', 'Kalan 67,77 TL (Masraf, İşlemiş Faiz) için faiz istenmemektedir.'],
    },
    {
      ad: 'S11-kambiyo-senet', senet: 'SENET', extra: { type: 'BOND', proceedingType: 'CAMBIO' },
      items: [{ amount: 777.43, ad: 'Senet' }, { amount: 61.17, ad: 'Protesto masrafı', itemType: 'EXPENSE', faizsiz: true }],
      code: 'KARMA_FAIZ_METNI_ONAY_BEKLIYOR', bekleyen: ['FAIZ_KARMA'], yazar: ['yalnız 777,43 TL tutarındaki kısmına', 'Kalan 61,17 TL'],
    },
    {
      ad: 'S11-kambiyo-cek', senet: 'CEK', extra: { type: 'CHECK', proceedingType: 'CAMBIO' },
      items: [{ amount: 777.43, ad: 'Çek' }, { amount: 77.74, ad: 'Çek tazminatı', itemType: 'CHECK_PENALTY', faizsiz: true }],
      code: 'KARMA_FAIZ_METNI_ONAY_BEKLIYOR', bekleyen: ['FAIZ_KARMA'], yazar: ['yalnız 777,43 TL tutarındaki kısmına', 'Kalan 77,74 TL'],
    },
    {
      ad: 'S11-ilamli-vekalet-ve-gider', extra: { proceedingType: 'JUDGMENT_ENFORCEMENT' },
      items: [{ amount: 777.43, ad: 'İlam alacağı' }, { amount: 61.17, ad: 'İlam vekâlet ücreti', itemType: 'ATTORNEY_FEE', faizsiz: true }, { amount: 12.34, ad: 'Yargılama gideri', itemType: 'EXPENSE', faizsiz: true }],
      code: 'KARMA_FAIZ_METNI_ONAY_BEKLIYOR', bekleyen: ['FAIZ_KARMA'], yazar: ['yalnız 777,43 TL tutarındaki kısmına', 'Kalan 73,51 TL'],
    },
    {
      ad: 'S43-faturalar', items: [{ amount: 777.43, ad: 'A faturası', start: '2026-09-01' }, { amount: 61.17, ad: 'B faturası', start: '2026-10-05' }],
      bekleyen: ['FAIZ_VADELERI_FARKLI'], yazar: ['777,43 TL için 01.09.2026, 61,17 TL için 05.10.2026 tarihinden itibaren'],
    },
    {
      ad: 'S19-tur-ve-baslangic-farkli',
      items: [{ amount: 777.43, ad: 'A faturası' }, { amount: 777.43, ad: 'B sözleşmesi', code: 'CONTRACTUAL', rate: 36.5, start: '2026-09-01' }, { amount: 61.17, ad: 'C faturası', code: 'COMMERCIAL_AVANS_3095_2_2' }],
      code: 'FARKLI_FAIZLER_KARSILASTIRILAMIYOR', bekleyen: ['FAIZ_KALEM_KALEM'],
      yazar: [
        '1) 777,43 TL (A faturası) için takip tarihinden itibaren YILLIK %31,00 (YASAL) değişen oranlarda faiz;', '2) 777,43 TL (B sözleşmesi) için 01.09.2026 tarihinden itibaren YILLIK %36,50 (SÖZLEŞME) sabit oranda faiz;',
        '3) 61,17 TL (C faturası) için takip tarihinden itibaren YILLIK %39,75',
      ],
    },
    {
      ad: 'S19-yan-alacak-ayri-faizli', items: [{ amount: 777.43, ad: 'A faturası' }, { amount: 61.17, ad: 'Cezai şart', itemType: 'CONTRACTUAL_PENALTY', code: 'CONTRACTUAL', rate: 36.5 }, { amount: 12.34, ad: 'Masraf', itemType: 'EXPENSE', faizsiz: true }],
      code: 'KARMA_FAIZ_METNI_ONAY_BEKLIYOR', bekleyen: ['FAIZ_KARMA'],
      yazar: ['1) 777,43 TL (A faturası) için', '2) 61,17 TL (Cezai şart) için takip tarihinden itibaren YILLIK %36,50', '12,34 TL (Masraf) için faiz istenmemektedir.'],
    },
    {
      ad: 'S19-bitis-gunlu', items: [{ amount: 777.43, ad: 'A faturası', end: '2026-12-01' }, { amount: 61.17, ad: 'B faturası' }],
      code: 'FAIZ_BITIS_GUNU_YAZILAMIYOR', bekleyen: ['FAIZ_KALEM_KALEM', 'FAIZ_BITIS_GUNU'],
      yazar: ['1) 777,43 TL (A faturası) için takip tarihinden 01.12.2026 tarihine kadar (bu gün hariç) YILLIK %31,00 (YASAL) değişen oranlarda faiz', '2) 61,17 TL (B faturası) için takip tarihinden itibaren'],
    },
    {
      ad: 'S19-donemli-sozlesme-orani', items: [{ amount: 777.43, ad: 'A sözleşmesi', code: 'CONTRACTUAL', rate: 30, schedule: [
        { kind: 'AKDI', currency: 'TRY', validFrom: '2026-01-01', validTo: '2026-12-31', annualRatePercent: 30, sourceReference: 'Sentetik sözleşme m.1' },
        { kind: 'AKDI', currency: 'TRY', validFrom: '2027-01-01', validTo: null, annualRatePercent: 36, sourceReference: 'Sentetik sözleşme m.1' }] }],
      extra: { interestType: 'SABIT' }, code: 'DONEMLI_ORAN_YAZILAMIYOR', bekleyen: ['FAIZ_KALEM_KALEM', 'FAIZ_DONEMLI_ORAN'],
      yazar: ['YILLIK 15.08.2026 gününden itibaren %30,00, 01.01.2027 gününden itibaren %36,00 (SÖZLEŞME) faiz'],
    },
    {
      ad: 'S6-doviz-TL-iki-donem', items: [{ amount: 1_000, ad: 'İhracat faturası', start: '2026-05-15', schedule: USD }], extra: CEVRILEN,
      code: 'DOVIZ_TAKIP_ONCESI_FAIZ', bekleyen: ['DOVIZ_TL_IKI_DONEM'],
      yazar: ['İşlemiş döviz faizi (15.05.2026 - 15.08.2026)', '9,20', '41.629,50 TL', 'asıl alacağın Türk Lirası karşılığına işleyecek (YILLIK %31,00 (YASAL) değişen oranlarda)', 'Takip gününden sonra döviz faizi istenmemekte'],
    },
    {
      ad: 'S6-ilamli-doviz-TL', items: [{ amount: 1_000, ad: 'İlam alacağı', start: '2026-05-15', schedule: USD }], extra: { ...CEVRILEN, proceedingType: 'JUDGMENT_ENFORCEMENT' },
      code: 'DOVIZ_TAKIP_ONCESI_FAIZ', bekleyen: ['DOVIZ_TL_IKI_DONEM'], yazar: ['41.629,50 TL', '9,20'],
    },
  ];

  it.each(senaryolar.map((s) => [s.ad, s] as const))('%s: onaysız durur, filigranlı taslağı görülür, onaylanınca bütün metin biçimlerinde çıkar', async (ad, { items, senet, extra, code = BEKLIYOR, bekleyen, yazar }) => {
    const id = await mkCase(items, extra, senet);
    const emir = extra?.proceedingType === 'JUDGMENT_ENFORCEMENT' ? 'icra-emri' : 'odeme-emri';
    for (const path of [`/template-engine/takip-talebi/case/${id}`, `/template-engine/case/${id}/pdf`, `/template-engine/case/${id}/word`, `/template-engine/${emir}/case/${id}`]) {
      expect({ path, ...waitingFor(bodyOf(await get(path).responseType('blob'))) }).toEqual({ path, code, bekleyen });
    }
    const kayit = () => Promise.all([db.documentArtifact.count({ where: { tenantId, caseId: id } }), db.interestCalculationRecord.count({ where: { tenantId, caseId: id } })]);
    const once = await kayit();
    for (const [format, type] of [['pdf', 'takip-talebi'], ['docx', 'takip-talebi'], ['pdf', emir], ['docx', emir]] as const) {
      const res = await taslak(id, format, type);
      expect({ ad, format, type, status: res.status, neden: bodyOf(res).message }).toEqual({ ad, format, type, status: 200, neden: undefined });
      const file = res.body as Buffer;
      if (format === 'docx') {
        const headers = new AdmZip(file).getEntries().filter(({ entryName }) => /^word\/header/.test(entryName)).map((entry) => entry.getData().toString('utf8'));
        expect(headers.some((xml) => xml.includes(`string="${PREVIEW_MARK}"`) && xml.includes("UYAP'a verilemez".replace("'", '&apos;')))).toBe(true);
      } else expect(readable(file)).toContain(stripWhitespace(PREVIEW_MARK));
      if (type === 'takip-talebi') for (const parca of yazar) expect({ format, parca, var: readable(file).includes(stripWhitespace(parca)) }).toEqual({ format, parca, var: true });
      expect(file.toString('latin1')).not.toContain('1234567890');
      save(`${ad}-${type}.${format}`, file);
    }
    expect(await kayit()).toEqual(once);

    await metinOnayla(db, tenantId, user.sahip);
    const claim = await takip(id);
    expect({ status: claim.status, neden: claim.body.message }).toEqual({ status: 200, neden: undefined });
    for (const parca of yazar) expect(stripWhitespace(claim.body.content)).toContain(stripWhitespace(parca));
    expect(claim.body.content).not.toContain(PREVIEW_MARK);
    for (const path of [`/template-engine/case/${id}/pdf`, `/template-engine/case/${id}/word`]) {
      const res = await get(path).responseType('blob');
      expect({ path, status: res.status, neden: bodyOf(res).message }).toEqual({ path, status: 200, neden: undefined });
      for (const parca of yazar) expect(readable(res.body as Buffer)).toContain(stripWhitespace(parca));
      expect(readable(res.body as Buffer)).not.toContain(stripWhitespace(PREVIEW_MARK));
    }
    expect((await get(`/template-engine/${emir}/case/${id}`)).status).toBe(200);
    // Eski ödeme emri de aynı toplamı ve isteği yazar
    if (emir === 'odeme-emri') expect({ status: (await get(`/documents/case/${id}/payment-order`).responseType('blob')).status }).toEqual({ status: 200 });
    // Karma, kalem kalem ve çevrilmiş istekte UYAP biçimleri onaydan sonra da kapalıdır; tür, oran ve başlangıç günü (S19, S43) XML / UDF'de zaten ayrı alandır
    if (!bekleyen.includes('FAIZ_VADELERI_FARKLI') && !ad.startsWith('S19-tur')) for (const format of ['xml', 'udf']) expect((await get(`/template-engine/case/${id}/${format}?type=takip-talebi`)).status).toBe(400);
  });

  it('S19: takipten önce oran değişmişse dönem açıklaması yalnız onaylıysa yazılır; onaysızken belge onsuz çıkar', async () => {
    const id = await mkCase([{ amount: 777.43, ad: 'A faturası', start: '2026-07-01' }]);
    const aciklama = stripWhitespace('Takip gününe kadar işlemiş faiz şu yıllık oranlarla hesaplanmıştır: 777,43 TL (A faturası) için 01.07.2026 gününden itibaren %24,00, 31.07.2026 gününden itibaren %31,00.');
    const once = await takip(id);
    expect([once.status, stripWhitespace(once.body.content).includes(aciklama)]).toEqual([200, false]);
    expect(readable((await taslak(id, 'pdf')).body as Buffer)).toContain(aciklama);
    await metinOnayla(db, tenantId, user.sahip, 'FAIZ_ORAN_DONEMLERI');
    expect(stripWhitespace((await takip(id)).body.content)).toContain(aciklama);
  });

  it('S6: takip kuruyla çevrilen ve faizi takip gününde başlayan döviz alacağı Türk Lirası faiziyle çıkar; UYAP dosyası kapalı kalır', async () => {
    const id = await mkCase([{ amount: 1_000, ad: 'İhracat faturası', schedule: USD }], { ...CEVRILEN, fxTlEquivalent: 41_250 });
    for (const path of [`/template-engine/takip-talebi/case/${id}`, `/template-engine/case/${id}/pdf`, `/template-engine/case/${id}/word`, `/template-engine/odeme-emri/case/${id}`, `/documents/case/${id}/payment-order`]) {
      const res = await get(path).responseType('blob');
      expect({ path, status: res.status, neden: bodyOf(res).message }).toEqual({ path, status: 200, neden: undefined });
    }
    const metin = stripWhitespace((await takip(id)).body.content);
    for (const parca of ['41.250,00 TL', 'takip tarihinden itibaren asıl alacağın Türk Lirası karşılığına işleyecek (YILLIK %31,00 (YASAL) değişen oranlarda) faizi']) expect(metin).toContain(stripWhitespace(parca));
    expect(metin).not.toContain(stripWhitespace('İşlemiş döviz faizi'));
    for (const format of ['xml', 'udf']) {
      const res = await get(`/template-engine/case/${id}/${format}?type=takip-talebi`);
      expect([format, res.status, bodyOf(res).code]).toEqual([format, 400, 'DOVIZ_TL_FAIZI_UYAP']);
    }
    expect((await get(`/uyap-export/validate/${id}`)).body).toMatchObject({ isValid: false });
    expect(await db.auditLog.count({ where: { tenantId, entityId: id, action: 'TAKIP_UYAP_FARKI_TESPIT' } })).toBe(0);
  });

  describe('faizi banka yazısındaki oranla istenen döviz alacağı (S6-B, S10-B)', () => {
    const MEVDUAT = { ad: 'İhracat faturası', code: 'MEVDUAT_USD_KAMU', schedule: USD };
    const yollar = (id: string) => [`/template-engine/takip-talebi/case/${id}`, `/template-engine/case/${id}/pdf`, `/template-engine/case/${id}/word`, `/template-engine/odeme-emri/case/${id}`, `/documents/case/${id}/payment-order`];
    const sonuclar = async (id: string) => Promise.all(yollar(id).map(async (path) => {
      const res = await get(path).responseType('blob');
      return [res.status, bodyOf(res).code, bodyOf(res).message];
    }));
    const tespit = (id: string) => db.auditLog.count({ where: { tenantId, entityId: id, action: 'TAKIP_UYAP_FARKI_TESPIT' } });
    const uyapKodu = async (id: string, format: string) => bodyOf(await get(`/template-engine/case/${id}/${format}?type=takip-talebi`).responseType('blob')).code;
    const DOVIZDE = { ...CEVRILEN, fxClaimForm: 'FIILI_ODEME_KURU', fxTlEquivalent: 41_250, metadata: {} };

    it('dövizde kalan alacakta belge kayıtlı orandan çıkar; yalnız UYAP dosyası kod nedeniyle kapalıdır', async () => {
      const id = await mkCase([{ amount: 1_000, ...MEVDUAT }], DOVIZDE);
      expect(await sonuclar(id)).toEqual(yollar(id).map(() => [200, undefined, undefined]));
      expect(stripWhitespace((await takip(id)).body.content)).toContain(stripWhitespace('YILLIK %3,65'));
      expect([await uyapKodu(id, 'xml'), await uyapKodu(id, 'udf'), await tespit(id)]).toEqual(['FAIZ_KODU_DOGRULANMADI', 'FAIZ_KODU_DOGRULANMADI', 0]);
    });

    it.each<[string, Partial<Item>, number, string]>([
      ['faiz takip gününde başlıyor', {}, 41_250, 'takip tarihinden itibaren asıl alacağın Türk Lirası karşılığına işleyecek (YILLIK %31,00 (YASAL) değişen oranlarda) faizi'],
      ['faiz takipten önce başlıyor', { start: '2026-05-15' }, 41_629.5, '9,20'],
    ])('takip kuruyla çevrilen alacakta karşılaştırma Türk Lirası üzerinden kurulur: %s', async (_ad, ek, fxTlEquivalent, yazar) => {
      await metinOnayla(db, tenantId, user.sahip);
      const id = await mkCase([{ amount: 1_000, ...MEVDUAT, ...ek }], { ...CEVRILEN, fxTlEquivalent });
      expect(await sonuclar(id)).toEqual(yollar(id).map(() => [200, undefined, undefined]));
      expect(stripWhitespace((await takip(id)).body.content)).toContain(stripWhitespace(yazar));
      expect(await uyapKodu(id, 'xml')).toMatch(/^(FAIZ_KODU_DOGRULANMADI|DOVIZ_TL_FAIZI_UYAP|DOVIZ_TAKIP_ONCESI_FAIZ)$/);
      expect(await tespit(id)).toBe(0);
    });

    it('kaleme banka yazısındakinden başka bir oran da yazılmışsa hangisinin istendiği belirsizdir: iki belge de durur', async () => {
      const id = await mkCase([{ amount: 1_000, ...MEVDUAT, rate: 5 }], DOVIZDE);
      for (const [status, code] of await sonuclar(id)) expect([status, code]).toEqual([400, 'TAKIP_UYAP_FARKI']);
    });
  });

  it.each([['takip kuruyla çevrilen', 'TAKIP_TARIHI_KURU'], ['dövizde kalan', 'FIILI_ODEME_KURU']])('S20: dayanağı olmayan döviz faizi, metinler onaylı olsa da ne kesin belgeye ne taslağa girer: %s', async (_ad, fxClaimForm) => {
    await metinOnayla(db, tenantId, user.sahip);
    const id = await mkCase([{ amount: 1_000, ad: 'İhracat faturası', start: '2026-05-15' }], { ...CEVRILEN, fxClaimForm, fxTlEquivalent: 41_250 });
    for (const path of [`/template-engine/takip-talebi/case/${id}`, `/template-engine/odeme-emri/case/${id}`, `/template-engine/case/${id}/onay-taslagi?format=pdf`, `/documents/case/${id}/payment-order`]) {
      const res = await get(path).responseType('blob');
      expect({ path, status: res.status, code: bodyOf(res).code, neden: bodyOf(res).message }).toEqual({ path, status: 400, code: 'INTEREST_RATE_UNAVAILABLE', neden: expect.stringContaining('TL oranı dövize uygulanmaz') });
    }
    expect(await db.interestCalculationRecord.count({ where: { tenantId, caseId: id } })).toBe(0);
  });

  it('S6: kayıtlı Türk Lirası karşılığı işlemiş döviz faizini içermiyorsa taslak da durur', async () => {
    const id = await mkCase([{ amount: 1_000, ad: 'İhracat faturası', start: '2026-05-15', schedule: USD }], { ...CEVRILEN, fxTlEquivalent: 41_250 });
    const res = await taslak(id, 'pdf');
    expect([res.status, bodyOf(res).code]).toEqual([400, 'DOVIZ_TALEP_BILGISI_CELISKILI']);
  });

  it('ön izleme yalnız PDF ve Word verir; onay bekleyen metin yoksa ve başka büronun dosyasında vermez', async () => {
    const duz = await mkCase([{ amount: 777.43, ad: 'A faturası' }]);
    expect(waitingFor(bodyOf(await taslak(duz, 'pdf'))).code).toBe('ONAY_BEKLEYEN_METIN_YOK');
    for (const format of ['xml', 'udf']) expect((await get(`/template-engine/case/${duz}/onay-taslagi?format=${format}`)).status).toBe(400);
    expect((await taslak(duz, 'pdf', 'takip-talebi', 'baska')).status).toBe(404);
  });
});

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
import * as request from 'supertest';
import { buildScopeApp } from '../../../../test/p3-scope-world';
import { metinOnayla } from '../../../../test/belge-metni-onayi';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { CaseModule } from '../../case/case.module';
import { CaseCollateralModule } from '../../case-collateral/case-collateral.module';
import { DocumentModule } from '../../document/document.module';
import { TemplateEngineModule } from '../template-engine.module';
import { readableDocumentText, stripWhitespace } from './pdf-text-extract';

/**
 * S45-A (owner 31.12.2026): rehin bilgisi ekran ucundan kaydedilir; takip talebi, ödeme emri ve icra emri ona göre çıkar ya da
 * durur. Gerçek HTTP, tek kullanımlık PostgreSQL. Kişiler ve tutarlar sentetiktir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) throw new Error('PLEDGE-DOCUMENTS DB gate blocked: CI requires an approved TEST_DATABASE_URL.');
const describeDb = TEST_DB_URL ? describe : describe.skip;

describeDb('Rehin ve ipotek belgeleri kayıtlı rehin bilgisine göre çıkar (gerçek HTTP + PostgreSQL)', () => {
  jest.setTimeout(300_000);
  let db: PrismaClient;
  let app: INestApplication;
  const suffix = randomUUID().slice(0, 8);
  const t = { a: `test-rehin-a-${suffix}`, b: `test-rehin-b-${suffix}` };
  type T = keyof typeof t;
  const admin = {} as Record<T, string>;
  const parties = {} as Record<T, { clientId: string; debtorId: string; lawyerId: string }>;
  let seq = 0;

  const http = () => request(app.getHttpServer());
  const get = (path: string, k: T = 'a') => http().get(path).set('x-test-user-id', admin[k]);
  const send = (method: 'post' | 'put', path: string, body: object, k: T = 'a') => http()[method](path).set('x-test-user-id', admin[k]).send(body);
  const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
  const UCUNCU = { ownerStatus: 'UCUNCU_KISI_REHIN_VERDI', ownerName: 'Sentetik Malik', ownerAddress: 'Malik Sokak 3' };
  const IPOTEK = { collateralType: 'IPOTEK', description: 'Sentetik taşınmaz', tapuInfo: '7774 ada 3 parsel', registrationDate: '2025-01-05', mortgageDeedNature: 'DIGER', ...UCUNCU };

  const mkCase = async (extra: Record<string, unknown>, k: T = 'a'): Promise<string> => {
    seq += 1;
    const { id } = await db.case.create({
      data: {
        tenantId: t[k], fileNumber: `REHIN-${seq}-${suffix}`, type: 'GENERAL_EXECUTION', currency: 'TRY', interestType: 'YASAL', caseDate: day('2026-02-01'), startDate: day('2026-02-01'), ...extra,
      } as never,
    });
    await db.caseClient.create({ data: { caseId: id, clientId: parties[k].clientId } as never });
    await db.caseLawyer.create({ data: { caseId: id, lawyerId: parties[k].lawyerId } as never });
    await db.caseDebtor.create({ data: { caseId: id, debtorId: parties[k].debtorId, role: 'ASIL_BORCLU' } as never });
    await db.claimItem.create({
      data: {
        tenantId: t[k], caseId: id, itemType: 'PRINCIPAL', status: 'ACTIVE', originalAmount: 777.43, demandedAmount: 777.43, amount: 777.43, currency: 'TRY', description: 'Asıl alacak',
        interestAccrualStatus: 'NO_INTEREST', noInterestReason: 'sentetik', noInterestConfirmedById: admin[k], noInterestConfirmedAt: new Date(),
      } as never,
    });
    return id;
  };
  // Etiket silmek yerine Word'ün metin düğümleri (w:t) okunur.
  const wordText = (raw: Buffer): string => [...new AdmZip(raw).readAsText('word/document.xml').matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g)].map((m) => m[1]).join('');
  const belge = async (path: string): Promise<{ status: number; code?: string; text: string }> => {
    const res = await get(path).responseType('blob');
    const raw = res.body as Buffer;
    if (res.status >= 300) return { status: res.status, code: JSON.parse(raw.toString('utf8')).code, text: raw.toString('utf8') };
    const isWord = raw.subarray(0, 2).toString('latin1') === 'PK';
    return { status: 200, text: isWord ? wordText(raw) : readableDocumentText(raw) };
  };
  const yollar = (caseId: string) => ({
    talep: `/template-engine/takip-talebi/case/${caseId}`, odeme: `/template-engine/odeme-emri/case/${caseId}`, icra: `/template-engine/icra-emri/case/${caseId}`, eski: `/documents/case/${caseId}/payment-order`,
  });
  const sonuc = async (caseId: string) => Object.fromEntries(await Promise.all(Object.entries(yollar(caseId)).map(async ([ad, path]) => { const { status, code } = await belge(path); return [ad, code ?? status]; })));
  const has = (text: string, parca: string) => expect(stripWhitespace(text)).toContain(stripWhitespace(parca));

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    for (const k of ['a', 'b'] as const) {
      await db.tenant.create({ data: { id: t[k], name: `Rehin ${k}`, slug: t[k] } as never });
      admin[k] = (await db.user.create({ data: { tenantId: t[k], email: `rehin-${k}-${suffix}@example.test`, name: 'Sentetik', surname: 'Yetkili', role: 'ADMIN' } as never })).id;
      await metinOnayla(db, t[k], admin[k]); // resmî ihtar ve işlemiş faiz metni onaylı büro; onaysız hâli belge-metni-onayi testinde
      const client = await db.client.create({ data: { tenantId: t[k], type: 'COMPANY', displayName: `Sentetik Alacaklı ${k}`, companyName: `Sentetik Alacaklı ${k}` } as never });
      const debtor = await db.debtor.create({ data: { tenantId: t[k], type: 'COMPANY', name: `Sentetik Borçlu ${k}` } as never });
      const lawyer = await db.lawyer.create({ data: { tenantId: t[k], name: 'Sentetik', surname: 'Vekil', barNumber: '1' } as never });
      parties[k] = { clientId: client.id, debtorId: debtor.id, lawyerId: lawyer.id };
    }
    app = await buildScopeApp(() => db, [CaseModule, TemplateEngineModule, DocumentModule, CaseCollateralModule]);
  });
  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
  });

  it('ipotek: kayıt yokken bütün belgeler durur; nitelik ödeme emri / icra emri ayrımını belirler', async () => {
    const caseId = await mkCase({ proceedingType: 'MORTGAGE' });
    expect(await sonuc(caseId)).toEqual({ talep: 'REHIN_BILGISI_EKSIK', odeme: 'REHIN_BILGISI_EKSIK', icra: 'REHIN_BILGISI_EKSIK', eski: 'REHIN_BILGISI_EKSIK' });

    const { body: kayit } = await send('post', '/case-collaterals', { caseId, ...IPOTEK }).expect(201);
    expect(kayit).toMatchObject({ mortgageDeedNature: 'DIGER', ownerName: 'Sentetik Malik', isPledgorDebtor: false });
    expect(await sonuc(caseId)).toEqual({ talep: 200, odeme: 200, icra: 'IPOTEKTE_ODEME_EMRI', eski: 200 });
    const [odeme, eski, talep] = await Promise.all([belge(yollar(caseId).odeme), belge(yollar(caseId).eski), belge(yollar(caseId).talep)]);
    has(odeme.text, '(ORNEK NO: 9)');
    has(eski.text, '(Örnek No: 9)');
    for (const { text } of [odeme, eski]) for (const parca of ['777,43', '7774 ada 3 parsel', 'Rehni veren üçüncü kişi: Sentetik Malik, Adres: Malik Sokak 3', 'İpotek belgesi: 05.01.2025', 'İİK m. 149/b']) has(text, parca);
    has(talep.text, 'Rehni veren üçüncü kişi: Sentetik Malik, Adres: Malik Sokak 3');

    await send('put', `/case-collaterals/${kayit.id}`, { mortgageDeedNature: 'KAYITSIZ_SARTSIZ_IKRAR' }).expect(200);
    expect(await sonuc(caseId)).toEqual({ talep: 200, odeme: 'IPOTEKTE_ICRA_EMRI', icra: 200, eski: 'IPOTEKTE_ICRA_EMRI' });
    const icra = await belge(yollar(caseId).icra);
    for (const parca of ['(ORNEK NO: 6)', '30 GUN icinde', 'Sentetik Malik']) has(icra.text, parca);
    expect(icra.text).not.toMatch(/DAYANAK ILAM/);

    await send('put', `/case-collaterals/${kayit.id}`, { mortgageDeedNature: 'KREDI_HESAP_OZETI' }).expect(200);
    expect((await belge(yollar(caseId).icra)).text).toMatch(/noterden tebliğ günü/);
    await send('put', `/case-collaterals/${kayit.id}`, { accountStatementServedAt: '2026-01-10' }).expect(200);
    has((await belge(yollar(caseId).icra)).text, 'tebliğ günü: 10.01.2026');
  });

  it('takip talebinin PDF ve Word biçiminde de 5. maddede rehnedilen ve malik yazar', async () => {
    const caseId = await mkCase({ proceedingType: 'MORTGAGE' });
    await send('post', '/case-collaterals', { caseId, ...IPOTEK, subsequentCreditor: 'Sentetik Banka', subsequentAddress: 'Banka Sokak 5' }).expect(201);
    for (const bicim of ['pdf', 'word']) {
      const { status, text } = await belge(`/template-engine/case/${caseId}/${bicim}`);
      expect({ bicim, status }).toEqual({ bicim, status: 200 });
      for (const parca of ['7774 ada 3 parsel', 'Sentetik Malik, Adres: Malik Sokak 3', 'Sentetik Banka, Adres: Banka Sokak 5']) has(text, parca);
    }
  });

  it('ilamlı taşınır rehninde ilam ve rehin bilgisiyle Örnek 44 çıkar; ilam yokken durur', async () => {
    const form = await db.formType.upsert({ where: { code: 'FORM_44' }, update: {}, create: { code: 'FORM_44', name: 'Form 44', title: 'Taşınır Rehni İlamlı Takip', category: 'IPOTEK_REHIN', procedureType: 'REHIN', hasJudgment: true } as never });
    const caseId = await mkCase({ formTypeId: form.id });
    await send('post', '/case-collaterals', { caseId, collateralType: 'TASIT_REHNI', description: 'Sentetik araç', vehiclePlate: '00 SNT 777', ownerStatus: 'BORCLU' }).expect(201);
    expect((await sonuc(caseId)).icra).toBe('ILAM_BILGISI_EKSIK');
    await db.caseJudgment.create({ data: { tenantId: t.a, caseId, courtName: 'Sentetik Mahkeme', caseNo: '2025/101', decisionNo: '2026/202', decisionDate: day('2026-01-20') } as never });
    expect(await sonuc(caseId)).toEqual({ talep: 200, odeme: 'ILAMLI_TAKIPTE_ICRA_EMRI', icra: 200, eski: 'ILAM_BOLUMU_YAZILAMIYOR' });
    const icra = await belge(yollar(caseId).icra);
    for (const parca of ['(ORNEK NO: 44)', 'Sentetik Mahkeme', '00 SNT 777', '7 GUN icinde']) has(icra.text, parca);
  });

  it('haciz yolundaki dosyada rehin kaydı belgeyi değiştirmez', async () => {
    const caseId = await mkCase({ proceedingType: 'GENERAL_EXECUTION' });
    const once = await belge(yollar(caseId).odeme);
    await send('post', '/case-collaterals', { caseId, collateralType: 'IPOTEK', description: 'Sentetik taşınmaz' }).expect(201);
    expect(await belge(yollar(caseId).odeme)).toEqual(once);
    expect(once.status).toBe(200);
  });

  it('başka büro rehin kaydını okuyamaz, değiştiremez, dosyaya kayıt ekleyemez; geçersiz değer reddedilir', async () => {
    const caseId = await mkCase({ proceedingType: 'MORTGAGE' });
    const { body } = await send('post', '/case-collaterals', { caseId, ...IPOTEK }).expect(201);
    await send('put', `/case-collaterals/${body.id}`, { ownerName: 'Yabancı' }, 'b').expect(404);
    await send('post', '/case-collaterals', { caseId, ...IPOTEK }, 'b').expect(404);
    const liste = await get(`/case-collaterals/case/${caseId}`, 'b');
    expect(liste.status === 404 || (liste.body as unknown[]).length === 0).toBe(true);
    for (const kotu of [{ mortgageDeedNature: 'BASKA' }, { ownerStatus: 'BASKA' }, { accountStatementServedAt: '2999-01-01' }]) {
      expect((await send('put', `/case-collaterals/${body.id}`, kotu).expect(400)).body.code).toBe('REHIN_BILGISI_GECERSIZ');
    }
    expect(await db.caseCollateral.findMany({ where: { caseId }, select: { ownerName: true, mortgageDeedNature: true } })).toEqual([{ ownerName: 'Sentetik Malik', mortgageDeedNature: 'DIGER' }]);
  });
});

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
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { metinOnayla } from '../../../../test/belge-metni-onayi';
import { appointFinanceManager, appointSecondFinanceApprover, grantClientFinance } from '../../../../test/finance-access';
import { sentetikOranSatirlari, sentetikOranSil } from '../../../../test/sentetik-oran-satirlari';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { StorageModule } from '../../../common/storage/storage.module';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { CaseModule } from '../../case/case.module';
import { DocumentModule } from '../../document/document.module';
import { ErrorLogModule } from '../../error-log/error-log.module';
import { MetricsRegistryModule } from '../../metrics-registry/metrics-registry.module';
import { OfficeApprovalService } from '../../office-approval/office-approval.service';
import { syntheticTckn } from '../../office-approval/__tests__/synthetic-tckn.fixture';
import { PdfModule } from '../../pdf/pdf.module';
import { UyapExportModule } from '../../uyap-export/uyap-export.module';
import { UyapModule } from '../../uyap/uyap.module';
import { TemplateEngineModule } from '../template-engine.module';
import { extractPdfText } from './pdf-text-extract';

/** Kayıtlı alacak ile belge aynı şeyi söyler: satır sessizce düşmez, tazminat iki kez istenmez, metin kayıtla çelişmez. */
const TEST_DB_URL = resolveTestDatabaseUrl();
const describeDb = TEST_DB_URL ? describe : describe.skip;
type Satir = Record<string, unknown>;
const GUN = new Date('2026-02-01');
const VADE = new Date('2026-01-15');
const KANUNI = { interestType: 'YASAL', interestRate: 24, interestStartDate: GUN };
const DISARIDA = 'ALACAK_SATIRI_BELGEYE_GIRMIYOR';
const KART_DISARIDA = 'KART_ASIL_ALACAK_BELGEYE_GIRMIYOR';
const ILAMLI = { proceedingType: 'JUDGMENT_ENFORCEMENT' };
/** İlamlı takipte ödeme emri düzenlenmez; o belge kendi nedeniyle durur. */
const ODEME_EMRI_YOK = 'ILAMLI_TAKIPTE_ICRA_EMRI';
const ILAMLI_BELGELER = ['takip-talebi', 'icra-emri'];
const ORAN_YOK = 'INTEREST_RATE_UNAVAILABLE';
const NAFAKA_DOSYASI = { ...ILAMLI, subCategory: 'NAFAKA' };

describeDb('belge ile kayıtlı alacak tutarlılığı (HTTP + DB)', () => {
  jest.setTimeout(300_000);
  let prisma: PrismaClient;
  let app: INestApplication;
  let clientId: string;
  let debtorId: string;
  let userId: string;
  let sequence = 0;
  const suffix = randomUUID().slice(0, 8);
  const tenantId = `test-ci-tutar-${suffix}`;

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await prisma.tenant.create({ data: { id: tenantId, name: 'CI TUTAR', slug: tenantId } });
    userId = (await prisma.user.create({ data: { tenantId, email: `tutar-${suffix}@example.test`, name: 'Sentetik', surname: 'Avukat', role: 'ADMIN' } })).id;
    await metinOnayla(prisma, tenantId, userId); // resmî ihtar ve işlemiş faiz metni onaylı büro; onaysız hâli belge-metni-onayi testinde
    const office = await prisma.office.create({ data: { tenantId, name: 'Sentetik büro' } });
    await prisma.lawyer.create({ data: { tenantId, officeId: office.id, userId, isActive: true, name: 'Sentetik', surname: 'Avukat', tckn: syntheticTckn(1) } });
    clientId = (await prisma.client.create({ data: { tenantId, type: 'COMPANY', companyName: 'Sentetik Alacaklı A.Ş.', displayName: 'Sentetik Alacaklı A.Ş.', vkn: '1234567890' } as never })).id;
    debtorId = (await prisma.debtor.create({ data: { tenantId, type: 'COMPANY', name: 'Sentetik Borçlu Ltd.' } as never })).id;
    const identity: CanActivate = {
      async canActivate(context: ExecutionContext) {
        const req = context.switchToHttp().getRequest();
        req.user = await prisma.user.findUnique({ where: { id: String(req.headers['x-test-user-id'] ?? '') }, include: { tenant: true } });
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

  // Büroda oran satırı yoktur: faiz isteyen belge durur. Oran gereken test satırı kendi yükler.
  afterEach(() => sentetikOranSil(prisma, [tenantId]));

  afterAll(async () => {
    await app?.close();
    await prisma.auditLog.deleteMany({ where: { tenantId } }).catch(() => undefined);
    await prisma.tenant.deleteMany({ where: { id: tenantId } }).catch(() => undefined);
    await prisma.$disconnect();
  });

  async function dosya(data: Satir = {}): Promise<string> {
    const { id: caseId } = await prisma.case.create({
      data: {
        tenantId, fileNumber: `TUT-${suffix}-${++sequence}`, type: 'GENERAL_EXECUTION', proceedingType: 'GENERAL_EXECUTION', currency: 'TRY', clientId,
        startDate: GUN, caseDate: GUN, ...data,
      } as never,
    });
    await prisma.caseClient.create({ data: { caseId, clientId } });
    await prisma.caseDebtor.create({ data: { caseId, debtorId } });
    if (data.proceedingType === ILAMLI.proceedingType) {
      await prisma.caseJudgment.create({
        data: { tenantId, caseId, courtName: 'Sentetik Mahkeme', caseNo: '2025/1', decisionNo: '2025/2', decisionDate: new Date('2025-12-01'), judgmentSummary: 'Sentetik hüküm' } as never,
      });
    }
    return caseId;
  }
  const satir = async (caseId: string, data: Satir) =>
    (await prisma.due.create({ data: { caseId, type: 'PRINCIPAL', amount: 777.43, currency: 'TRY', description: 'Sentetik satır', dueDate: GUN, ...data } as never })).id;
  const kalem = async (caseId: string, { amount = 777.43, dueId, ...data }: Satir & { dueId?: string } = {}) =>
    (await prisma.claimItem.create({
      data: {
        tenantId, caseId, itemType: 'PRINCIPAL', originalAmount: amount, demandedAmount: amount, amount, currency: 'TRY', description: 'Sentetik kalem', status: 'ACTIVE',
        interestAccrualStatus: data.interestType ? 'ACCRUES' : 'NO_INTEREST', ...(dueId ? { metadata: { dueSync: { sourceDueId: dueId } } } : {}), ...data,
      } as never,
    })).id;
  const senet = (caseId: string, instrumentType: string) =>
    prisma.caseInstrument.create({ data: { tenantId, caseId, instrumentType, serialNo: 'S-1', issueDate: GUN, maturityDate: VADE, amount: 777.43, currency: 'TRY' } as never });

  const iste = (path: string, body?: object) => {
    const http = request(app.getHttpServer());
    return (body ? http.post(path).send(body) : http.get(path)).set('x-test-user-id', userId).responseType('blob');
  };
  const govde = (res: { body: unknown }) => (res.body as Buffer).toString('utf8');
  /** Belge çıktıysa metni, durduysa kodu. */
  const sonuc = async (path: string, body?: object): Promise<string> => {
    const res = await iste(path, body);
    if (res.status >= 300) {
      const hata = JSON.parse(govde(res) || '{}'); // PDF ucunun ret yanıtı da JSON gövdelidir
      return String(hata.code ?? hata.message ?? res.status);
    }
    return String(res.headers['content-type']).includes('json') ? String(JSON.parse(govde(res)).content ?? 'ÜRETİLDİ') : 'ÜRETİLDİ';
  };
  const ileti = async (path: string) => String(JSON.parse(govde(await iste(path))).message);
  const metin = (caseId: string, tur = 'takip-talebi') => sonuc(`/template-engine/${tur}/case/${caseId}`);
  const BELGELER = ['takip-talebi', 'odeme-emri', 'icra-emri'];
  const belgeYollari = (id: string): Array<[string, object?]> => [
    ...BELGELER.flatMap((tur): Array<[string, object?]> => [
      [`/template-engine/${tur}/case/${id}`],
      ...['pdf', 'word', 'udf', 'xml'].map((b): [string] => [`/template-engine/case/${id}/${b}?type=${tur}`]),
      ...['docx', 'pdf', 'xml'].map((b): [string, object] => [`/template-engine/cases/${id}/documents/${b}?type=${tur}`, {}]),
    ]),
    [`/pdf/takip-talebi/${id}`],
  ];

  /** İlamlı dosyanın bütün belge yolları bu kodla durur. */
  const ilamlidaHepsiDurur = async (id: string, kod: string) => {
    for (const [path, body] of belgeYollari(id)) expect({ path, sonuc: await sonuc(path, body) }).toEqual({ path, sonuc: path.includes('odeme-emri') ? ODEME_EMRI_YOK : kod });
  };

  describe('kaleme bağlı olmayan alacak satırı söylenmeden düşmez', () => {
    const hepsiDurur = (id: string) => ilamlidaHepsiDurur(id, DISARIDA);

    it('nafaka satırları alacak kalemi değilken yanında masraf kalemi olan dosyanın hiçbir belgesi çıkmaz; ileti nedenini söyler', async () => {
      const id = await dosya(NAFAKA_DOSYASI);
      for (const amount of [5001, 5002, 5003]) await satir(id, { type: 'NAFAKA', amount });
      await kalem(id, { itemType: 'EXPENSE', amount: 61.17 });
      await hepsiDurur(id);
      const mesaj = await ileti(`/template-engine/icra-emri/case/${id}`);
      expect(mesaj).toContain('Nafaka (3 satır)');
      expect(mesaj).toContain('eksik');
    });

    it('nafaka satır satır aynı tutarla kalem yapılınca belge hepsiyle çıkar; biri eksik kalırsa yine durur', async () => {
      const id = await dosya(NAFAKA_DOSYASI);
      for (const amount of [5001, 5002]) await satir(id, { type: 'NAFAKA', amount });
      await kalem(id, { amount: 5001, dueDate: GUN });
      expect(await metin(id, 'icra-emri')).toBe(DISARIDA);
      await kalem(id, { amount: 5002, dueDate: GUN });
      for (const tur of ILAMLI_BELGELER) expect(await metin(id, tur)).toContain('10.003,00');
    });

    it('ilamlı dosyada kaleme bağlanmamış masraf satırı da belgeyi durdurur', async () => {
      const id = await dosya(ILAMLI);
      await kalem(id, { dueId: await satir(id, {}) });
      await satir(id, { type: 'EXPENSE', amount: 999.99 });
      await hepsiDurur(id);
      expect(await ileti(`/template-engine/takip-talebi/case/${id}`)).toContain('Masraf (1 satır)');
    });

    it('onayla iptal edilen kalemin satırı ve kalemi hiç olmayan eski dosya belgeyi durdurmaz; yalnız sanal kaleme bağlı satır durdurur', async () => {
      const iptal = await dosya(ILAMLI);
      await kalem(iptal, { dueId: await satir(iptal, {}) });
      await kalem(iptal, { itemType: 'EXPENSE', amount: 61.17, status: 'CANCELLED', dueId: await satir(iptal, { type: 'EXPENSE', amount: 61.17 }) });
      expect(await metin(iptal, 'icra-emri')).toContain('777,43');
      const eski = await dosya(NAFAKA_DOSYASI);
      for (const amount of [5001, 5002]) await satir(eski, { type: 'NAFAKA', amount, accruesInterest: false });
      expect(await metin(eski, 'icra-emri')).toContain('10.003,00');
      const sanal = await dosya(ILAMLI);
      await kalem(sanal);
      await kalem(sanal, { itemType: 'EXPENSE', amount: 61.17, isVirtual: true, dueId: await satir(sanal, { type: 'EXPENSE', amount: 61.17 }) });
      expect(await metin(sanal, 'icra-emri')).toBe(DISARIDA);
    });

    it('ilamsız dosyada fark önce kaydedilir; UYAP dosyası da durur ve ikinci nedeni söyler', async () => {
      const id = await dosya();
      await kalem(id, { itemType: 'EXPENSE', amount: 61.17 });
      await satir(id, { type: 'NAFAKA', amount: 5001 });
      const dogrulama = JSON.parse(govde(await iste(`/uyap-export/validate/${id}`)));
      expect(dogrulama.isValid).toBe(false);
      expect(String(dogrulama.errors)).toContain('Nafaka (1 satır)');
      for (const path of [`/uyap/xml/case/${id}`, `/uyap/xml/case/${id}/download`]) expect(await sonuc(path)).toBe('TAKIP_UYAP_FARKI');
      for (const path of [`/template-engine/odeme-emri/case/${id}`, `/documents/case/${id}/payment-order`]) expect(await sonuc(path)).toBe('TAKIP_UYAP_FARKI'); // soru 12-A
    });
  });
  describe('bağı olmayan satır, yalnız kesin eşleşen kalemle yazılmış sayılır', () => {
    it('rastlantıyla aynı tutarda ayrı bir asıl alacak kalemi nafaka satırını yazılmış göstermez; ileti ikinci kez eklenmemesini söyler', async () => {
      for (const dueDate of [new Date('2025-11-15'), null]) {
        const id = await dosya(NAFAKA_DOSYASI);
        await satir(id, { type: 'NAFAKA', amount: 5001 });
        await kalem(id, { amount: 5001, dueDate });
        for (const tur of ILAMLI_BELGELER) expect({ dueDate, tur, sonuc: await metin(id, tur) }).toEqual({ dueDate, tur, sonuc: DISARIDA });
        const mesaj = await ileti(`/template-engine/icra-emri/case/${id}`);
        expect(mesaj).toContain('Nafaka (1 satır)');
        expect(mesaj).toContain('vade');
        expect(mesaj).toContain('ikinci kez eklemeyin');
        await prisma.claimItem.updateMany({ where: { caseId: id }, data: { dueDate: GUN } });
        expect(await metin(id, 'icra-emri')).toContain('5.001,00');
      }
    });

    it('aynı tutarlı aylık satırlar kendi vadeleriyle eşleşir; vadesi tutmayan ay belgeyi durdurur', async () => {
      const id = await dosya(NAFAKA_DOSYASI);
      const mart = new Date('2026-03-01');
      for (const dueDate of [GUN, mart]) await satir(id, { type: 'NAFAKA', amount: 5001, dueDate });
      await kalem(id, { amount: 5001, dueDate: GUN });
      const ikinci = await kalem(id, { amount: 5001, dueDate: GUN });
      expect(await metin(id, 'icra-emri')).toBe(DISARIDA);
      await prisma.claimItem.update({ where: { id: ikinci }, data: { dueDate: mart } });
      expect(await metin(id, 'icra-emri')).toContain('10.002,00');
    });
  });
  describe('dosya kartındaki asıl alacak hiçbir satırda ve kalemde yoksa belge onu söylemeden dışarıda bırakmaz', () => {
    const KART_CELISKILI = 'KART_KALEM_CELISKISI'; // soru 28-A
    const MASRAF = { type: 'EXPENSE', amount: 61.17, accruesInterest: false };
    const onizleme = async (id: string) => JSON.parse(govde(await iste(`/documents/case/${id}/preview-data`)));

    it('kalemi olmayan eski dosyada hiçbir belge çıkmaz, kart tutarı da belgeye yazılmaz; ileti nedenini söyler', async () => {
      const id = await dosya({ ...ILAMLI, principalAmount: 5000 });
      await satir(id, MASRAF);
      await ilamlidaHepsiDurur(id, KART_DISARIDA);
      const mesaj = await ileti(`/template-engine/icra-emri/case/${id}`);
      expect(mesaj).toContain('Dosya kartında');
      expect(mesaj).not.toContain('5.000');
      const { amounts, amountsWarning } = await onizleme(id);
      expect(amounts).toMatchObject({ principal: 0, expenses: 61.17, total: 61.17 });
      expect(amountsWarning).toBe(mesaj);

      await satir(id, { amount: 5000, accruesInterest: false });
      expect(await metin(id, 'icra-emri')).toContain('5.061,17');
      expect(await onizleme(id)).toMatchObject({ amounts: { total: 5061.17 } });
      expect(await onizleme(id)).not.toHaveProperty('amountsWarning');
    });

    it('ilamsız dosyada eski belge uçları, dilekçeler ve UYAP dosyası da durur', async () => {
      // Haciz / satış belgesi müvekkilin mali yetkisini ister; o kapı burada ölçülen nedenden önce gelir
      await grantClientFinance(prisma, tenantId, userId, clientId);
      const id = await dosya({ principalAmount: 5000 });
      await satir(id, MASRAF);
      const yollar: Array<[string, object?]> = [
        [`/template-engine/odeme-emri/case/${id}`], [`/template-engine/itirazin-iptali/case/${id}`], [`/template-engine/tasarrufun-iptali/case/${id}`],
        [`/documents/case/${id}/payment-order`], [`/documents/case/${id}/sale-request`, { assetDetails: { items: ['Sentetik hacizli mal'], assetKind: 'DIGER' } }],
        [`/documents/case/${id}/seizure-notice`, { targetType: 'BANK', targetDetails: { bankName: 'Sentetik Banka' } }],
      ];
      for (const [path, body] of yollar) expect({ path, sonuc: await sonuc(path, body) }).toEqual({ path, sonuc: KART_DISARIDA });
      const dogrulama = JSON.parse(govde(await iste(`/uyap-export/validate/${id}`)));
      expect(dogrulama.isValid).toBe(false);
      expect(String(dogrulama.errors)).toContain('Dosya kartında');
      for (const path of [`/uyap/xml/case/${id}`, `/uyap-export/download/${id}`]) expect((await iste(path)).status).toBe(400);
    });

    it('sonradan masraf kalemi eklenmesi de durumu gizlemez; onayla iptal edilen asıl alacak kayıtlı karardır, belgeyi durdurmaz', async () => {
      const id = await dosya({ ...ILAMLI, principalAmount: 5000 });
      await kalem(id, { itemType: 'EXPENSE', amount: 61.17, dueId: await satir(id, MASRAF) });
      expect(await metin(id, 'icra-emri')).toBe(KART_DISARIDA);
      await kalem(id, { amount: 5000, status: 'CANCELLED' });
      expect(await metin(id, 'icra-emri')).toContain('61,17');
    });

    it('eski önizleme ile yeni belge her dosya biçiminde aynı tutarı verir ya da belge durur', async () => {
      const A = { accruesInterest: false };
      await sentetikOranSatirlari(prisma, tenantId); // yalnız kartı olan dosyada faiz istenmediği kayıtlı değildir: oran aranır
      const bicimler: Array<[string, Satir, Satir[], Satir[], string]> = [
        ['yalnız kart', { principalAmount: 5000, interestType: 'YASAL', metadata: { interestTypeSource: 'REQUEST_EXPLICIT' } }, [], [], '5.000,00'],
        ['kart + masraf', { principalAmount: 5000 }, [MASRAF], [], KART_DISARIDA],
        ['kart + sıfır tutarlı asıl alacak + masraf', { principalAmount: 5000 }, [{ ...A, amount: 0 }, MASRAF], [], KART_DISARIDA],
        ['kart + farklı asıl alacak satırı', { principalAmount: 5000 }, [A], [], KART_CELISKILI],
        ['kart + aynı tutarlı asıl alacak satırı', { principalAmount: 777.43 }, [A], [], '777,43'],
        ['kart + kira', { principalAmount: 5000 }, [{ ...A, type: 'KIRA' }, MASRAF], [], KART_CELISKILI],
        ['kart + kalem', { principalAmount: 5000 }, [], [{}], KART_CELISKILI],
        ['kart + aynı tutarlı kalem', { principalAmount: 777.43 }, [], [{}], '777,43'],
        ['kart + yalnız masraf kalemi', { principalAmount: 5000 }, [], [{ itemType: 'EXPENSE' }], KART_DISARIDA],
        ['kart + yalnız sanal asıl alacak', { principalAmount: 5000 }, [], [{ isVirtual: true }, { itemType: 'EXPENSE' }], KART_DISARIDA],
        ['kartsız faiz ve yan alacak', {}, [{ ...A, type: 'INTEREST', amount: 30 }, { ...A, type: 'TAZMINAT', amount: 40 }, MASRAF], [], '131,17'],
      ];
      for (const [ad, data, satirlar, kalemler, beklenen] of bicimler) {
        const id = await dosya(data);
        for (const s of satirlar) await satir(id, s);
        for (const k of kalemler) await kalem(id, k);
        const belge = await metin(id, 'odeme-emri');
        const { amounts, amountsWarning } = await onizleme(id);
        if ([KART_DISARIDA, KART_CELISKILI].includes(beklenen)) expect({ ad, belge, uyari: Boolean(amountsWarning) }).toEqual({ ad, belge: beklenen, uyari: true });
        else {
          expect({ ad, belge }).toEqual({ ad, belge: expect.stringContaining(beklenen) });
          expect({ ad, toplam: amounts.total.toLocaleString('tr-TR', { minimumFractionDigits: 2 }), uyari: amountsWarning }).toEqual({ ad, toplam: beklenen, uyari: undefined });
        }
      }
    });
  });
  describe('satırdaki "faiz işlemez" kaydı', () => {
    it('yalnız nafaka satırı olan dosyada tanınır: takip talebi faiz istemeden çıkar', async () => {
      const id = await dosya(NAFAKA_DOSYASI);
      for (const amount of [5001, 5002]) await satir(id, { type: 'NAFAKA', amount, accruesInterest: false });
      const talep = await metin(id);
      expect(talep).toContain('10.003,00');
      expect(talep).not.toMatch(/tarihinden itibaren asıl alacağa işleyecek/);
    });

    it('ekrandan istenir, ikinci kişinin onayıyla satıra yazılır, satırdaki faiz bilgisi kalkar ve geri alınabilir', async () => {
      const onaylayan = (await prisma.user.create({ data: { tenantId, email: `tutar-2-${suffix}@example.test`, name: 'Sentetik', surname: 'Ortak', role: 'ADMIN' } })).id;
      const office = await prisma.office.findFirstOrThrow({ where: { tenantId } });
      await prisma.lawyer.create({ data: { tenantId, officeId: office.id, userId: onaylayan, isActive: true, name: 'Sentetik', surname: 'Ortak', lawyerRank: 'PARTNER', tckn: syntheticTckn(2) } });
      for (const id of [userId, onaylayan]) await grantClientFinance(prisma, tenantId, id, clientId);
      await appointFinanceManager(prisma, tenantId, userId);
      await appointSecondFinanceApprover(prisma, tenantId, onaylayan);

      const id = await dosya(NAFAKA_DOSYASI);
      const dueId = await satir(id, { type: 'NAFAKA', amount: 5001, ...KANUNI });
      const { id: lawyerId } = await prisma.lawyer.findFirstOrThrow({ where: { tenantId, userId } });
      await prisma.caseLawyer.create({ data: { caseId: id, lawyerId, role: 'RESPONSIBLE', isResponsible: true, casePermissions: { canEditFinance: true } } });
      const degistir = async (body: object) => {
        const res = await request(app.getHttpServer()).patch(`/cases/${id}/dues/${dueId}`).set('x-test-user-id', userId).send(body);
        expect(res.body).toMatchObject({ approvalRequired: true, fields: expect.arrayContaining(['interestAccrualStatus']) });
        await app.get(OfficeApprovalService).approve(res.body.approvalRequestId, onaylayan);
        return prisma.due.findUniqueOrThrow({ where: { id: dueId } });
      };
      expect(await degistir({ interestAccrualStatus: 'NO_INTEREST', noInterestReason: 'Sentetik gerekçe', interestTypeCode: null })).toMatchObject({
        accruesInterest: false, interestType: null, interestTypeCode: null, interestRate: null, interestStartDate: null,
      });
      expect(await metin(id)).toContain('5.001,00');
      expect(await degistir({ interestAccrualStatus: 'UNKNOWN' })).toMatchObject({ accruesInterest: true });
      expect(await metin(id)).toBe(ORAN_YOK);
    });

    it('kayıt yoksa faiz istenmiş sayılır; satırda faiz bilgisi de yazılıysa kayıt çelişkilidir: belge durur', async () => {
      for (const data of [{}, { accruesInterest: false, interestType: 'YASAL' }, { accruesInterest: false, interestRate: 24 }, { accruesInterest: false, interestStartDate: GUN }]) {
        const id = await dosya(NAFAKA_DOSYASI);
        await satir(id, { type: 'NAFAKA', amount: 5001, ...data });
        expect({ data, sonuc: await metin(id) }).toEqual({ data, sonuc: 'accruesInterest' in data ? 'FAIZ_KAYDI_CELISKILI' : ORAN_YOK });
      }
    });
  });
  describe('çek takip talebinde tazminat', () => {
    const cekDosyasi = async () => {
      const id = await dosya({ type: 'CHECK', proceedingType: 'CAMBIO' });
      await kalem(id, { dueId: await satir(id, {}) });
      await senet(id, 'CEK');
      return id;
    };
    const pdfCumlesi = async (id: string) => extractPdfText((await iste(`/template-engine/case/${id}/pdf?type=takip-talebi`)).body as Buffer).text.replace(/\s+/g, '');

    it('kalemi varsa tutarın içindedir; metin onu ikinci kez istemez ve PDF ile aynı şeyi ister', async () => {
      const id = await cekDosyasi();
      await kalem(id, { itemType: 'CHECK_PENALTY', amount: 77.74 });
      const talep = await metin(id);
      expect(talep).toContain('855,17');
      expect(talep).toContain('icra gideri ve vek.ücr. ile tahsili');
      expect(talep).not.toContain('%10 çek tazminatı');
      const pdf = await pdfCumlesi(id);
      expect(pdf).toContain('855,17');
      expect(pdf).toContain('icragiderivevek.ücr.iletahsili');
    });

    it('istenmemişse ya da istek iptal edilmişse metin çıkar ve tazminatı hiç anmaz', async () => {
      const id = await cekDosyasi();
      for (const iptal of [false, true]) {
        if (iptal) await kalem(id, { itemType: 'CHECK_PENALTY', amount: 77.74, status: 'CANCELLED' });
        const talep = await metin(id);
        expect(talep).toContain('777,43 TL tutarındaki çek alacağının icra gideri ve vek.ücr. ile tahsili');
        expect(talep).not.toMatch(/tazminat|855,17/i);
      }
      expect(await metin(id, 'odeme-emri')).toContain('777,43');
      expect(await pdfCumlesi(id)).toContain('777,43');
    });

    it('tazminat başka türde kayıtlıysa tutarı toplamda bir kez yer alır, metin ikinci kez istemez', async () => {
      const id = await cekDosyasi();
      await kalem(id, { itemType: 'PENALTY', amount: 77.74 });
      const talep = await metin(id);
      expect(talep).toContain('855,17 TL tutarındaki çek alacağının icra gideri ve vek.ücr. ile tahsili');
      expect(talep).not.toContain('%10');
    });
  });
  describe('dosyasız çek taslağında tazminat, dosyalı yolla aynı kurala bağlıdır', () => {
    const METIN_UCLARI = ['', '/preview', '/download'];
    const taslak = (subCategory: string, ...ekler: object[]) => ({
      fileNumber: '', filingDate: '2026-02-01', executionOffice: { name: '', city: '' }, creditors: [{ type: 'COMPANY', name: 'Sentetik Taslak A.Ş.' }], lawyers: [],
      debtors: [{ type: 'COMPANY', role: 'BORCLU', name: 'Sentetik Borçlu Ltd.', address: '' }],
      claimItems: [{ type: 'PRINCIPAL', description: 'Asıl Alacak', amount: 777.43, currency: 'TRY' }, ...ekler],
      totals: { principal: 777.43, interest: 0, fees: 77.74, total: 855.17, currency: 'TRY' },
      interestInfo: { type: 'TICARI', description: '', variableRate: true, demanded: false }, caseType: 'KAMBIYO', subCategory, executionPath: 'HACIZ',
    });

    it('tazminat istenmemişse metin çıkar ve tazminatı anmaz; PDF çıkar', async () => {
      for (const uc of METIN_UCLARI) {
        const talep = await sonuc(`/template-engine/takip-talebi${uc}`, taslak('CEK'));
        expect({ uc, tutar: talep === 'ÜRETİLDİ' || talep.includes('777,43'), tazminat: /tazminat|855,17/i.test(talep) }).toEqual({ uc, tutar: true, tazminat: false });
      }
      expect(await sonuc('/template-engine/takip-talebi/pdf', taslak('CEK'))).toBe('ÜRETİLDİ');
    });

    it.each(['CHECK_PENALTY', 'COMPENSATION', 'CEK_TAZMINATI'])('istemcinin yazdığı tazminat satırı (%s) taslağa alınmaz: metin yine durur, ileti nedenini söyler', async (type) => {
      const govdeyi = taslak('CEK', { type, description: 'Çek Tazminatı', amount: 77.74, currency: 'TRY' });
      for (const uc of METIN_UCLARI) expect({ uc, sonuc: await sonuc(`/template-engine/takip-talebi${uc}`, govdeyi) }).toEqual({ uc, sonuc: 'CEK_TAZMINATI_KALEMI_YOK' });
    });

    it('sunucunun hesapladığı tazminat varsa metin çıkar ve tazminatı ikinci kez istemez', async () => {
      const cekFormationPreview = { instruments: [{ amount: 777.43, currency: 'TRY', isBounced: true, bounceDate: '2026-01-20' }], debtors: [{ tempId: 'd-1', role: 'KESIDECI' }] };
      const talep = await sonuc('/template-engine/takip-talebi', { ...taslak('CEK'), cekFormationPreview });
      expect(talep).toContain('855,17');
      expect(talep).not.toContain('vek.ücr., %10 çek tazminatı');
    });

    it('senet taslağı etkilenmez; toplamı istemciden değil kalemlerden yazar', async () => {
      const talep = await sonuc('/template-engine/takip-talebi', taslak('SENET'));
      expect(talep).toContain('777,43');
      expect(talep).not.toContain('855,17');
    });
  });
  describe('kambiyo metni kayıtlı faizle çelişmez', () => {
    it.each([['CEK', 'CHECK'], ['SENET', 'BOND']])('%s: kanuni faiz kayıtlıyken metin de PDF de kaydı yazar, "ticari faizi" ya da "vade" yazılmaz', async (tur, type) => {
      await sentetikOranSatirlari(prisma, tenantId);
      const id = await dosya({ type, proceedingType: 'CAMBIO', interestType: 'YASAL', metadata: { interestTypeSource: 'REQUEST_EXPLICIT' } });
      await kalem(id, { ...KANUNI, dueId: await satir(id, KANUNI) });
      await senet(id, tur);
      const talep = await metin(id);
      expect(talep).toContain(' ve takip tarihinden itibaren asıl alacağa işleyecek (YILLIK %24,00 (YASAL)');
      expect(talep).not.toMatch(/ticari faiz|vade tarihinden/i);
      const pdf = await iste(`/template-engine/case/${id}/pdf?type=takip-talebi`);
      expect(pdf.status).toBe(200);
      expect(extractPdfText(pdf.body as Buffer).text.replace(/\s+/g, '')).toContain('YILLIK%24,00(YASAL)');
    });

    it.each(['CEK', 'SENET'])('dosyasız taslak (%s): kanuni faiz seçiliyken hiçbir biçim "ticari faizi" yazmaz', async (subCategory) => {
      await sentetikOranSatirlari(prisma, tenantId);
      const taslak = {
        fileNumber: '', filingDate: '2026-02-01', executionOffice: { name: '', city: '' }, creditors: [{ type: 'COMPANY', name: 'Sentetik Taslak A.Ş.' }], lawyers: [],
        debtors: [{ type: 'COMPANY', role: 'BORCLU', name: 'Sentetik Borçlu Ltd.', address: '' }],
        claimItems: [{ type: 'PRINCIPAL', description: 'Asıl Alacak', amount: 100, currency: 'TRY' }],
        totals: { principal: 100, interest: 0, fees: 0, total: 100, currency: 'TRY' },
        interestInfo: { type: 'YASAL', rate: 24, description: '', variableRate: true }, caseType: 'KAMBIYO', subCategory, executionPath: 'HACIZ',
      };
      const talep = await sonuc('/template-engine/takip-talebi', taslak);
      expect(talep).toContain('YILLIK %24,00 (YASAL)');
      expect(talep).not.toMatch(/ticari faiz/i);
      const pdf = await iste('/template-engine/takip-talebi/pdf', taslak);
      expect(pdf.status).toBeLessThan(300);
      expect(extractPdfText(pdf.body as Buffer).text.replace(/\s+/g, '')).toContain('YILLIK%24,00(YASAL)');
    });

    it('faiz istenmeyen senet dosyasının metni çıkar; faiz cümlesi yoktur', async () => {
      const id = await dosya({ type: 'BOND', proceedingType: 'CAMBIO' });
      await kalem(id, { dueId: await satir(id, {}) });
      await senet(id, 'SENET');
      const talep = await metin(id);
      expect(talep).toContain('icra gideri ve vek.ücr. ile tahsili');
      expect(talep).not.toContain('ticari faizi');
    });
  });
  it('hiç kalemi olmayan eski dosyada eski belge uçları da bütün satırları toplar', async () => {
    const id = await dosya();
    await satir(id, { accruesInterest: false });
    await satir(id, { type: 'KIRA', amount: 300, accruesInterest: false });
    await satir(id, { type: 'VEKALET_UCRETI', amount: 200, accruesInterest: false });
    expect(await metin(id, 'odeme-emri')).toContain('1.277,43');
    expect(JSON.parse(govde(await iste(`/documents/case/${id}/preview-data`))).amounts).toMatchObject({ principal: 1077.43, interest: 0, expenses: 200, total: 1277.43 });
  });
  it('karara bağlanan fark, dosya karşılaştırılamaz hâle gelince "giderildi" diye kaydedilmez', async () => {
    const id = await dosya();
    await kalem(id, { dueId: await satir(id, {}) });
    await satir(id, { type: 'EXPENSE', amount: 70.02 }); // eski kaydın tutarı kalemden farklı
    await kalem(id, { itemType: 'EXPENSE', amount: 61.17, dueDate: GUN });
    const kayitlar = async () => (await prisma.auditLog.findMany({ where: { tenantId, entityId: id, action: { startsWith: 'TAKIP_UYAP_FARKI_' } }, orderBy: { createdAt: 'asc' } })).map((k) => k.action.replace('TAKIP_UYAP_FARKI_', ''));
    expect(await metin(id)).toBe('TAKIP_UYAP_FARKI');
    const { imza } = JSON.parse(govde(await iste(`/template-engine/cases/${id}/uyap-farki`)));
    const karar = await iste(`/template-engine/cases/${id}/uyap-farki/karar`, { karar: 'TAKIP_TALEBI_DOGRU', gerekce: 'Sentetik gerekçe: masrafın kalemdeki tutarı istenecektir.', imza });
    expect(karar.status).toBeLessThan(300);

    await prisma.case.update({ where: { id }, data: { type: 'BOND', proceedingType: 'CAMBIO' } as never });
    await senet(id, 'SENET');
    await metin(id);
    expect(await kayitlar()).toEqual(['TESPIT', 'KARAR']);

    await prisma.caseInstrument.deleteMany({ where: { caseId: id } });
    await prisma.case.update({ where: { id }, data: { type: 'GENERAL_EXECUTION', proceedingType: 'GENERAL_EXECUTION' } as never });
    expect(await metin(id)).toBe('TAKIP_UYAP_FARKI');
    await prisma.due.updateMany({ where: { caseId: id, type: 'EXPENSE' }, data: { amount: 61.17 } });
    expect(await metin(id)).toContain('838,60');
    expect(await kayitlar()).toEqual(['TESPIT', 'KARAR', 'GIDERILDI']);
  });
  it('UYAP doğrulaması, indirmenin reddedeceği dosyaya "geçerli" demez; indirme aynı kodla durur', async () => {
    const cek = await dosya({ type: 'BOND', proceedingType: 'CAMBIO' });
    await kalem(cek, { dueId: await satir(cek, {}) });
    await senet(cek, 'SENET');
    const belirsiz = await dosya();
    const dueId = await satir(belirsiz, {});
    for (const amount of [777.43, 5]) await kalem(belirsiz, { amount, dueId });
    for (const [id, neden, kod] of [[cek, 'çek / senet', 'LEGACY_UYAP_INSTRUMENT_DATA_UNAVAILABLE'], [belirsiz, 'birden çok alacak kalemi', 'DUE_CANONICAL_BINDING_AMBIGUOUS']]) {
      const dogrulama = JSON.parse(govde(await iste(`/uyap-export/validate/${id}`)));
      expect(dogrulama.isValid).toBe(false);
      expect(String(dogrulama.errors)).toContain(neden);
      expect(await sonuc(`/uyap-export/download/${id}`)).toBe(kod);
      expect(await sonuc('/uyap-export/batch/download', { caseIds: [id] })).toBe(kod);
    }
  });
});

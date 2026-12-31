jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));
// Oran kapısı (soru 6-A) bugün faiz isteyen belgeyi zaten durdurur; fark kuralı oran doğrulanmış sayılarak ölçülür.
import { aktarimMetni, KAPI } from '../../uyap/__tests__/uyap-ic-veri';
import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AuthGuard } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { SABIT_METINLER, metinOnayla } from '../../../../test/belge-metni-onayi';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { StorageModule } from '../../../common/storage/storage.module';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { CaseModule } from '../../case/case.module';
import { DocumentModule } from '../../document/document.module';
import { ErrorLogModule } from '../../error-log/error-log.module';
import { MetricsRegistryModule } from '../../metrics-registry/metrics-registry.module';
import { syntheticTckn } from '../../office-approval/__tests__/synthetic-tckn.fixture';
import { PdfModule } from '../../pdf/pdf.module';
import { UyapExportModule } from '../../uyap-export/uyap-export.module';
import { UyapModule } from '../../uyap/uyap.module';
import { UyapXmlService } from '../../uyap/uyap-xml.service';
import { TakipUyapDisputeService } from '../takip-uyap-dispute.service';
import { TemplateEngineModule } from '../template-engine.module';
import { sentetikOranSatirlari, sentetikOranSil } from '../../../../test/sentetik-oran-satirlari';

/** Owner kararı 27.12.2026, soru 23-A: takip talebi ile UYAP farklıysa ikisi de durur; fark giderilmeden karar belgeyi açmaz. */
const TEST_DB_URL = resolveTestDatabaseUrl();
const describeDb = TEST_DB_URL ? describe : describe.skip;
type Path = [name: string, method: 'GET' | 'POST', path: string, body?: object];
const FARK = 'TAKIP_UYAP_FARKI';
const BEKLIYOR = 'TAKIP_UYAP_KARAR_BEKLIYOR';
const KARMA = 'KARMA_FAIZ_METNI_ONAY_BEKLIYOR';
const GEREKCE = 'Sentetik gerekçe: masraf faizsiz istenecektir.';

describeDb('23-A — takip talebi / UYAP farkı (HTTP + DB)', () => {
  jest.setTimeout(300_000);
  let prisma: PrismaClient;
  let app: INestApplication;
  let clientId: string;
  let debtorId: string;
  let templateCode: string;
  const users = { yonetici: '', avukat: '', pasifAvukat: '', izleyici: '', yabanci: '' };
  let sequence = 0;
  const suffix = randomUUID().slice(0, 8);
  const tenantId = `test-ci-fark-${suffix}`;
  const yabanciTenant = `test-ci-farkb-${suffix}`;
  const oncekiGorunum = process.env.OFFICE_CASE_VIEW_SCOPE_ENABLED;

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    for (const id of [tenantId, yabanciTenant]) await prisma.tenant.create({ data: { id, name: 'CI FARK', slug: id } });
    const user = async (ad: string, role: string, tenant = tenantId) =>
      (await prisma.user.create({ data: { tenantId: tenant, email: `fark-${ad}-${suffix}@example.test`, name: 'Sentetik', surname: ad, role: role as never } })).id;
    users.yonetici = await user('Yonetici', 'ADMIN');
    users.avukat = await user('Avukat', 'ADMIN');
    await metinOnayla(prisma, tenantId, users.yonetici, ...SABIT_METINLER); // resmî ihtar ve işlemiş faiz metni onaylı büro; onaysız hâli belge-metni-onayi testinde
    users.pasifAvukat = await user('Pasif', 'ADMIN');
    users.izleyici = await user('Izleyici', 'VIEWER');
    users.yabanci = await user('Yabanci', 'ADMIN', yabanciTenant);
    const office = await prisma.office.create({ data: { tenantId, name: 'Sentetik büro' } });
    await sentetikOranSatirlari(prisma, tenantId); // belge, takip gününün doğrulanmış oranı olmadan üretilmez (soru 6-A)
    for (const [sira, [userId, isActive]] of ([[users.avukat, true], [users.pasifAvukat, false], [users.izleyici, true]] as const).entries()) {
      await prisma.lawyer.create({ data: { tenantId, officeId: office.id, userId, isActive, name: 'Sentetik', surname: `Avukat ${sira}`, tckn: syntheticTckn(sira + 1) } });
    }
    clientId = (await prisma.client.create({ data: { tenantId, type: 'COMPANY', companyName: 'Sentetik Alacaklı A.Ş.', displayName: 'Sentetik Alacaklı A.Ş.', vkn: '1234567890' } as never })).id;
    debtorId = (await prisma.debtor.create({ data: { tenantId, type: 'COMPANY', name: 'Sentetik Borçlu Ltd.' } as never })).id;
    templateCode = `TAKIP_TALEBI_FARK_${suffix}`;
    await prisma.documentTemplate.create({ data: { code: templateCode, name: 'Sentetik', title: 'Sentetik', category: 'TAKIP_TALEBI', templateContent: 'TAKİP TALEBİ {{fileNumber}}' } as never });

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

  afterAll(async () => {
    if (oncekiGorunum === undefined) delete process.env.OFFICE_CASE_VIEW_SCOPE_ENABLED;
    else process.env.OFFICE_CASE_VIEW_SCOPE_ENABLED = oncekiGorunum;
    await app?.close();
    await prisma.documentTemplate.deleteMany({ where: { code: templateCode } }).catch(() => undefined);
    for (const id of [tenantId, yabanciTenant]) {
      await prisma.auditLog.deleteMany({ where: { tenantId: id } }).catch(() => undefined);
      await sentetikOranSil(prisma, [id]);
      await prisma.tenant.deleteMany({ where: { id } }).catch(() => undefined);
    }
    await prisma.$disconnect();
  });

  const GUN = new Date('2026-02-01');
  const FAIZSIZ = { interestType: null, interestRate: null, interestStartDate: null };
  const KANUNI = { interestType: 'YASAL', interestRate: 24, interestStartDate: GUN };
  type Kalem = Record<string, any>;
  /** Kartın faiz türü ilk asıl alacağın türüyle uyumludur; çelişen kart belgeyi durdurur (soru 28-A). */
  const KART: Record<string, string> = { TICARI: 'TICARI', SABIT: 'SABIT', COMMERCIAL_AVANS_3095_2_2: 'TICARI', TTK_1530: 'TICARI', COMMERCIAL_FIXED: 'SABIT', CONTRACTUAL: 'SABIT' };
  /** `bagli`: kalem ile Due aynı kayda bağlıdır (olağan dosya); `due` / `kalem` yalnız o tarafta farklı değer yazar. */
  async function seedCase(rows: Array<{ ortak?: Kalem; due?: Kalem | null; kalem?: Kalem | null; bagli?: boolean }>, data: Record<string, unknown> = {}): Promise<string> {
    const { id: caseId } = await prisma.case.create({
      data: {
        tenantId, fileNumber: `FRK-${suffix}-${++sequence}`, type: 'GENERAL_EXECUTION', proceedingType: 'GENERAL_EXECUTION', currency: 'TRY', clientId,
        startDate: GUN, caseDate: GUN, interestType: KART[{ ...rows[0]?.ortak, ...rows[0]?.kalem }.interestTypeCode ?? { ...rows[0]?.ortak, ...rows[0]?.kalem }.interestType] ?? 'YASAL', metadata: { interestTypeSource: 'REQUEST_EXPLICIT' }, ...data,
      } as never,
    });
    await prisma.caseClient.create({ data: { caseId, clientId } });
    await prisma.caseDebtor.create({ data: { caseId, debtorId } });
    for (const { ortak = {}, due = {}, kalem = {}, bagli = true } of rows) {
      const base = { type: 'PRINCIPAL', amount: 777.43, ...FAIZSIZ, ...ortak };
      const dueRow = due && (await prisma.due.create({ data: { caseId, currency: 'TRY', description: 'Sentetik kalem', dueDate: GUN, ...base, ...due } as never }));
      if (kalem) {
        const { type, amount, ...faiz } = { ...base, ...kalem };
        await prisma.claimItem.create({
          data: {
            tenantId, caseId, itemType: type, originalAmount: amount, demandedAmount: amount, amount, currency: 'TRY', description: 'Sentetik kalem', dueDate: GUN, status: 'ACTIVE',
            interestAccrualStatus: faiz.interestType ? 'ACCRUES' : 'NO_INTEREST', ...faiz, ...(dueRow && bagli ? { metadata: { dueSync: { sourceDueId: dueRow.id } } } : {}),
          } as never,
        });
      }
    }
    return caseId;
  }

  const send = ([, method, path, body = {}]: Path, userId = users.yonetici) =>
    (method === 'GET' ? request(app.getHttpServer()).get(path) : request(app.getHttpServer()).post(path).send(body)).set('x-test-user-id', userId).responseType('blob');
  const json = (res: { body: unknown }) => JSON.parse((res.body as Buffer).toString('utf8') || '{}') as Record<string, any>;
  const durum = async (id: string, userId = users.avukat) => json(await send(['', 'GET', `/template-engine/cases/${id}/uyap-farki`], userId));
  const kararVer = (id: string, body: object, userId = users.avukat) => send(['', 'POST', `/template-engine/cases/${id}/uyap-farki/karar`, body], userId);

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
    ['kayıtlı şablon', 'GET', `/documents/case/${id}/generate/${templateCode}`],
  ];
  const uyapYollari = (id: string): Path[] => [
    ['UYAP indir', 'GET', `/uyap-export/download/${id}`], ['UYAP toplu indir', 'POST', '/uyap-export/batch/download', { caseIds: [id] }],
    ['UYAP XML', 'GET', `/uyap/xml/case/${id}`], ['UYAP XML indir', 'GET', `/uyap/xml/case/${id}/download`],
  ];
  async function sonuc(paths: Path[]) {
    const out: Record<string, unknown> = {};
    for (const path of paths) {
      const res = await send(path);
      out[path[0]] = res.status === 400 ? (json(res).code ?? 'NEDENLİ_RET') : res.status < 300 ? 'ÜRETİLDİ' : res.status;
    }
    return out;
  }
  /** `.udf` indirme ucu dosya vermez (D08-03): öteki yollar üretilirken yalnız genel kapıyı söyler, dosyanın kendi engeli varsa onu. */
  const hepsi = (paths: Path[], value: unknown) => Object.fromEntries(paths.map(([name]) => [name, value === 'ÜRETİLDİ' && name.startsWith('UDF indir') ? KAPI : value]));
  /** İki belgenin de bütün yolları; UYAP dışa aktarımı nedenini kodsuz listeler. */
  async function ikisiDeDurur(id: string, kod: string) {
    expect(await sonuc(talepYollari(id))).toEqual(hepsi(talepYollari(id), kod));
    for (const [yol, neden] of Object.entries(await sonuc(uyapYollari(id)))) expect({ yol, uretildi: neden === 'ÜRETİLDİ', yalnizGenelKapi: neden === KAPI }).toEqual({ yol, uretildi: false, yalnizGenelKapi: false });
    const tekil = json(await send(['', 'POST', '/uyap-export/single', { caseId: id }]));
    expect({ success: tekil.success, xml: tekil.xml }).toEqual({ success: false, xml: undefined });
    const toplu = json(await send(['', 'POST', '/uyap-export/batch', { caseIds: [id] }]));
    expect({ success: toplu.success, xml: toplu.xml }).toEqual({ success: false, xml: undefined });
  }
  /** Fark engeli yok: takip talebi her biçimde çıkar; UYAP uçlarında yalnız genel kapı kalır. */
  async function ikisiDeCikar(id: string) {
    expect(await sonuc(talepYollari(id))).toEqual(hepsi(talepYollari(id), 'ÜRETİLDİ'));
    expect(await sonuc(uyapYollari(id))).toEqual(hepsi(uyapYollari(id), KAPI));
  }
  const kayitlar = (id: string) => prisma.auditLog.findMany({ where: { tenantId, entityId: id, action: { startsWith: 'TAKIP_UYAP_FARKI_' } }, orderBy: { createdAt: 'asc' } });
  /** Masrafın tutarı takip talebinin kaynağında ve eski dosya kaydında farklı; hangisinin doğru olduğu bilinemez (sentetik tutarlar). */
  const masrafFarki = () => seedCase([{}, { ortak: { type: 'EXPENSE', amount: 61.17 }, due: { amount: 70.02 }, bagli: false }]);
  const masrafiDuzelt = (id: string) => prisma.due.updateMany({ where: { caseId: id, type: 'EXPENSE' }, data: { amount: 61.17 } });
  const uyapMetni = (id: string) => aktarimMetni(app, id, tenantId, users.yonetici);

  it('fark yoksa iki belge de her yoldan çıkar, kayıt oluşmaz', async () => {
    const id = await seedCase([{}, { ortak: { type: 'EXPENSE', amount: 61.17 } }]);
    await ikisiDeCikar(id);
    expect(await durum(id)).toMatchObject({ durum: 'FARK_YOK', farklar: [], kararVerebilir: false, engeller: [] });
    expect(await kayitlar(id)).toHaveLength(0);
  });

  it('masraf iki belgede farklı tutarda: ikisi de bütün yollarda durur, fark söylenir ve bir kez kaydedilir', async () => {
    const id = await masrafFarki();
    await ikisiDeDurur(id, FARK);
    const ret = json(await send(talepYollari(id)[0]));
    expect(ret.farklar.map((f: { alan: string }) => f.alan)).toEqual(['yan alacak tutarı']);
    expect(ret.message).toContain('ikisi de oluşturulmadı');
    expect((await kayitlar(id)).map((k) => k.action)).toEqual(['TAKIP_UYAP_FARKI_TESPIT']);
    expect(await prisma.documentArtifact.count({ where: { caseId: id } })).toBe(0);
    // Soru 12-A: aynı alacağı yazan ödeme emri de aynı farkla durur; fark giderilince avukat kararını o da bekler
    const odemeEmri: Path = ['', 'GET', `/template-engine/odeme-emri/case/${id}`];
    expect(json(await send(odemeEmri))).toMatchObject({ code: 'TAKIP_UYAP_FARKI', message: expect.stringContaining('yan alacak tutarı') });
    await masrafiDuzelt(id);
    expect(json(await send(odemeEmri))).toMatchObject({ code: 'TAKIP_UYAP_KARAR_BEKLIYOR' });
  });

  it('olağan yasal faizli dosya: oran kaleme yazılmadığı hâlde iki taraf aynı doğrulanmış tablodan okur, takip talebi çıkar', async () => {
    const id = await seedCase([{ ortak: { ...KANUNI, interestRate: null } }]);
    const talep = talepYollari(id).filter(([ad]) => ad !== 'kayıtlı şablon'); // kayıtlı şablon faiz istenen dosyada basılmaz (55-A)
    expect(await sonuc(talep)).toEqual(hepsi(talep, 'ÜRETİLDİ'));
    expect(await sonuc(uyapYollari(id))).toEqual(hepsi(uyapYollari(id), KAPI));
    expect(await durum(id)).toMatchObject({ durum: 'FARK_YOK', farklar: [] });
    expect(await kayitlar(id)).toHaveLength(0);
  });

  it('işlemiş faiz satırında yazılı dönem yeni faiz isteği sayılmaz, takip talebi çıkar; satırda faiz oranı yazılıysa ikisi de durur', async () => {
    const donem = { type: 'INTEREST', amount: 61.17, interestStartDate: new Date('2026-01-10') };
    const olagan = { ortak: { ...KANUNI, interestRate: null } };
    for (const interestAccrualStatus of ['UNKNOWN', 'NO_INTEREST']) {
      const id = await seedCase([olagan, { ortak: donem, kalem: { interestAccrualStatus } }]);
      const talep = talepYollari(id).filter(([ad]) => ad !== 'kayıtlı şablon');
      expect({ interestAccrualStatus, ...(await sonuc(talep)) }).toEqual({ interestAccrualStatus, ...hepsi(talep, 'ÜRETİLDİ') });
      expect(await sonuc(uyapYollari(id))).toEqual(hepsi(uyapYollari(id), KAPI));
      expect(await durum(id)).toMatchObject({ durum: 'FARK_YOK', farklar: [] });
    }
    await ikisiDeDurur(await seedCase([olagan, { ortak: { ...donem, interestRate: 9 }, kalem: { interestAccrualStatus: 'UNKNOWN' } }]), FARK);
  });

  it('oran doğrulanmamışsa olağan dosya yine durur', async () => {
    const id = await seedCase([{ ortak: { ...KANUNI, interestRate: null } }]);
    await prisma.rateSchedule.updateMany({ where: { tenant: { tenantId }, interestType: 'LEGAL_3095' }, data: { status: 'TASLAK' } });
    try {
      for (const neden of Object.values(await sonuc(talepYollari(id)))) expect(neden).not.toBe('ÜRETİLDİ');
      for (const neden of Object.values(await sonuc(uyapYollari(id)))) expect(['ÜRETİLDİ', KAPI]).not.toContain(neden);
    } finally {
      await prisma.rateSchedule.updateMany({ where: { tenant: { tenantId }, interestType: 'LEGAL_3095' }, data: { status: 'DOGRULANDI' } });
    }
  });

  // Karşılaştırma aynı değeri kendisiyle karşılaştırmaz: UYAP satırının tek alanı oynatılınca iki belge de durur
  it.each<[string, Kalem, string[]]>([
    ['tür', { interestType: 'AVANS' }, ['faiz türü', 'faiz oranı']], ['oran', { interestRate: 25 }, ['faiz oranı']], ['gün', { interestStartDate: '2026-01-31' }, ['faiz başlangıç günü']],
    ['matrah', { amount: 777.42 }, ['faiz uygulanan tutar']], ['faiz isteği', { interestType: null, interestRate: null, interestStartDate: null }, ['faiz bilgisi']],
  ])('UYAP satırında yalnız %s farklıysa ikisi de durur', async (_ad, degisen, alanlar) => {
    const id = await seedCase([{ ortak: { ...KANUNI, interestRate: null } }]);
    const asil = (TakipUyapDisputeService.prototype as any).exportLines;
    const casus = jest.spyOn(TakipUyapDisputeService.prototype as any, 'exportLines').mockImplementation(function (this: unknown, ...args: unknown[]) {
      const sonucu = asil.apply(this, args);
      return { ...sonucu, lines: sonucu.lines.map((line: object) => ({ ...line, ...degisen })) };
    });
    try {
      await ikisiDeDurur(id, FARK);
      expect(json(await send(talepYollari(id)[0])).farklar.map((f: { alan: string }) => f.alan)).toEqual(alanlar);
    } finally {
      casus.mockRestore();
    }
  });

  it.each<[string, Kalem, string[]]>([
    ['kalemde değişken faize ayrıca yazılmış oran', { interestRate: 25 }, ['faiz oranı']],
    ['kalemin eski ve yeni tür alanı çelişiyor', { interestType: 'AVANS', interestTypeCode: 'LEGAL_3095' }, ['faiz türü', 'faiz oranı']],
  ])('gerçek kayıt farkı (%s) iki belgeyi de durdurur', async (_ad, kalem, alanlar) => {
    const id = await seedCase([{ ortak: { ...KANUNI, interestRate: null } }]);
    await prisma.claimItem.updateMany({ where: { caseId: id }, data: kalem });
    await ikisiDeDurur(id, FARK);
    expect(json(await send(talepYollari(id)[0])).farklar.map((f: { alan: string }) => f.alan)).toEqual(alanlar);
  });

  it.each([['KIRA', 'PRINCIPAL', 'kira alacağı'], ['AIDAT', 'PRINCIPAL', 'aidat'], ['PRIM', 'PRINCIPAL', 'prim'], ['KOMISYON', 'EXPENSE', 'komisyon']])(
    'UYAP iç denetim verisi: %s satırından doğan kalem genel kod almaz, nedeni eksik listesinde yazar', async (dueType, itemType, ad) => {
      const id = await seedCase([{}, { due: { type: dueType, amount: 61.17 }, kalem: { type: itemType, amount: 61.17 } }]);
      const { xml, eksikler } = await app.get(UyapXmlService, { strict: false }).buildInternalCheckXml(id, tenantId, { actorUserId: users.yonetici });
      expect(eksikler.filter((neden) => neden.includes(ad))).toHaveLength(1);
      expect(xml.match(/alacakKalemKod="\d+"/g)).toEqual(['alacakKalemKod="7168"']); // yalnız asıl alacak
    });

  it('nafaka satırı olan dosyada ileti satırın takip talebine girmediğini söyler', async () => {
    const id = await seedCase([{}, { ortak: { type: 'NAFAKA', amount: 61.17 }, kalem: null }]);
    const ret = json(await send(talepYollari(id)[0]));
    expect(ret.code).toBe(FARK);
    expect(ret.farklar).toContainEqual({ alan: 'nafaka satırı', takipTalebi: 'yazılmıyor (alacak kalemi değil)', uyap: '61,17 TRY' });
    expect(ret.message).toContain('nafaka satırı (takip talebi: yazılmıyor');
  });

  // Takip talebi artık kalemin kendi başlangıç gününü yazar (K-23): UYAP ile gün farkı doğmaz, dayanağı seçilmemiş gün ikisini de durdurur
  it('takipten önceki faiz başlangıcı: dayanaksızsa ikisi de durur, dayanağı seçilince takip talebi o günden işlemiş faizi ayrı satır yazar', async () => {
    const id = await seedCase([{ ortak: { ...KANUNI, interestStartDate: new Date('2026-01-10') } }]);
    const talep = talepYollari(id).filter(([ad]) => ad !== 'kayıtlı şablon'); // kayıtlı şablon faiz istenen dosyada basılmaz (55-A)
    expect(await sonuc(talep)).toEqual(hepsi(talep, 'FAIZ_BASLANGICI_DAYANAKSIZ'));
    for (const neden of Object.values(await sonuc(uyapYollari(id)))) expect(['ÜRETİLDİ', KAPI]).not.toContain(neden);
    expect(json(await send(talepYollari(id)[0])).message).toContain('10.01.2026');
    await prisma.claimItem.updateMany({ where: { caseId: id }, data: { interestStartDateProvenance: 'MANUAL_LAWYER_CONFIRMED' } });
    expect(await sonuc(talep)).toEqual(hepsi(talep, 'ÜRETİLDİ'));
    const { content } = json(await send(talepYollari(id)[0])); // soru 13-A: 777,43 x %24 x 22 / 365
    for (const parca of ['11,25 TL İşlemiş faiz (10.01.2026 - 01.02.2026)', '788,68 TL', 've takip tarihinden itibaren asıl alacağa']) expect(content).toContain(parca);
    expect(await uyapMetni(id)).toContain('2026-01-10');
    expect(await durum(id)).toMatchObject({ durum: 'FARK_YOK', farklar: [] });
  });

  // Faizi kalemden kaleme değişen dosya kalem kalem karşılaştırılır (GO-06H, 2)
  const ONAYLI = (gun: string) => ({ interestRate: null, interestStartDate: new Date(gun), interestStartDateProvenance: 'MANUAL_LAWYER_CONFIRMED' });
  const ikiGunlu = (ikinci: Kalem = {}) => seedCase([
    { ortak: { ...KANUNI, interestRate: null, interestStartDate: new Date('2026-01-10') }, kalem: ONAYLI('2026-01-10') },
    { ortak: { ...KANUNI, interestRate: null, interestStartDate: new Date('2026-01-20'), amount: 61.17 }, kalem: { ...ONAYLI('2026-01-20'), ...ikinci } },
  ]);

  it('vadeleri farklı iki kalem: takip talebi her kalemin işlemiş faizini ayrı satır yazar ve bütün biçimlerde çıkar', async () => {
    const id = await ikiGunlu();
    const talep = talepYollari(id).filter(([ad]) => ad !== 'kayıtlı şablon');
    expect(await sonuc(talep)).toEqual(hepsi(talep, 'ÜRETİLDİ'));
    expect(await sonuc(uyapYollari(id))).toEqual(hepsi(uyapYollari(id), KAPI));
    const { content } = json(await send(talepYollari(id)[0]));
    for (const parca of ['11,25 TL İşlemiş faiz (10.01.2026 - 01.02.2026)', '0,48 TL İşlemiş faiz (20.01.2026 - 01.02.2026)', '850,33 TL', 've takip tarihinden itibaren asıl alacağa']) expect(content).toContain(parca);
    const xml = ((await send(['', 'GET', `/template-engine/case/${id}/xml?type=takip-talebi`])).body as Buffer).toString('utf8');
    // Takipten önceki ham günler yazılmaz; faiz başlangıcı takip günüdür (soru 13-A, D08-02)
    expect(xml.match(/<(?:Interest)?StartDate>.*<\/(?:Interest)?StartDate>/g)).toEqual(['<InterestStartDate>2026-02-01</InterestStartDate>', '<InterestStartDate>2026-02-01</InterestStartDate>', '<StartDate>2026-02-01</StartDate>']);
    expect(xml).toContain('<Total>850.33</Total>');
    const udf = json(await send(['', 'GET', `/template-engine/case/${id}/udf?type=takip-talebi`]));
    expect(JSON.stringify(udf)).not.toMatch(/itemDemands|itemStarts/);
    const uyap = await uyapMetni(id);
    expect([uyap.includes('2026-01-10'), uyap.includes('2026-01-20')]).toEqual([true, true]);
    expect(await durum(id)).toMatchObject({ durum: 'FARK_YOK', farklar: [], engeller: [] });
  });

  it.each<[string, (lines: any[]) => any[], string[]]>([
    ['iki kalemin günleri yer değiştirirse (toplamlar ve gün kümesi aynı kalır)', ([a, b]) => [{ ...a, interestStartDate: b.interestStartDate }, { ...b, interestStartDate: a.interestStartDate }], ['faiz başlangıç günü', 'faiz başlangıç günü']],
    ['ikinci kalemin türü değişirse', ([a, b]) => [a, { ...b, interestType: 'AVANS' }], ['faiz türü', 'faiz oranı']],
    ['ikinci kalemin oranı değişirse', ([a, b]) => [a, { ...b, interestRate: 24.5 }], ['faiz oranı']],
    ['ikinci kalemin faizi düşerse', ([a, b]) => [a, { ...b, interestType: null, interestRate: null, interestStartDate: null }], ['faiz bilgisi']],
    ['tutar bir kalemden ötekine kayarsa', ([a, b]) => [{ ...a, amount: 777.42 }, { ...b, amount: 61.18 }], ['kalem tutarı', 'kalem tutarı']],
  ])('vadeleri farklı kalemlerde UYAP satırlarında %s ikisi de durur', async (_ad, degistir, alanlar) => {
    const id = await ikiGunlu();
    const asil = (TakipUyapDisputeService.prototype as any).exportLines;
    const casus = jest.spyOn(TakipUyapDisputeService.prototype as any, 'exportLines').mockImplementation(function (this: unknown, ...args: unknown[]) {
      const sonucu = asil.apply(this, args);
      return { ...sonucu, lines: degistir([...sonucu.lines].sort((a, b) => b.amount - a.amount)) };
    });
    try {
      await ikisiDeDurur(id, FARK);
      expect(json(await send(talepYollari(id)[0])).farklar.map((f: { alan: string }) => f.alan)).toEqual(alanlar);
    } finally {
      casus.mockRestore();
    }
  });

  it.each<[string, Parameters<typeof seedCase>[0], Record<string, unknown>, string]>([
    ['tutar', [{ due: { amount: 700.01 }, bagli: false }], {}, 'faiz uygulanan tutar'],
  ])('%s farkı takip talebini de durdurur', async (_ad, rows, data, alan) => {
    const id = await seedCase(rows, data);
    await ikisiDeDurur(id, FARK);
    expect(json(await send(talepYollari(id)[0])).farklar.map((f: { alan: string }) => f.alan)).toContain(alan);
  });

  // UYAP dosyası eski kayıt yerine takip talebinin kaynağını (alacak kalemini) yazar; iki belge aynı kaldığından fark doğmaz.
  it.each<[string, Parameters<typeof seedCase>[0]]>([
    ['eski kayıtta masraf faizli, kalemde faizsiz', [{}, { ortak: { type: 'EXPENSE', amount: 61.17 }, due: KANUNI, bagli: false }]],
    ['eski kayıtta asıl alacak faizli, kalemde faizsiz', [{ due: KANUNI, bagli: false }]],
    ['yan kalemin eski kaydı yok', [{}, { ortak: { type: 'EXPENSE', amount: 61.17 }, due: null }]],
  ])('%s: UYAP dosyası kalemi yazar, fark yoktur', async (_ad, rows) => {
    const id = await seedCase(rows);
    await ikisiDeCikar(id);
    const xml = await uyapMetni(id);
    expect(xml).not.toMatch(/faiz|itibaren/i);
    if (rows.length > 1) expect(xml).toContain('61,17 TRY');
    expect(await kayitlar(id)).toHaveLength(0);
  });

  it('karar tek başına farklı belgeyi açmaz; karar + düzeltme açar', async () => {
    const id = await masrafFarki();
    const gorunum = await durum(id);
    expect(gorunum).toMatchObject({ durum: 'FARK_VAR', kararVerebilir: true, karar: null });
    expect((await kararVer(id, { karar: 'TAKIP_TALEBI_DOGRU', gerekce: GEREKCE, imza: gorunum.imza })).status).toBe(201);
    expect(await durum(id)).toMatchObject({ durum: 'FARK_VAR', karar: { karar: 'TAKIP_TALEBI_DOGRU', gerekce: GEREKCE, kararVeren: 'Sentetik Avukat' } });
    await ikisiDeDurur(id, FARK);

    await masrafiDuzelt(id);
    await ikisiDeCikar(id);
    expect((await kayitlar(id)).map((k) => k.action)).toEqual(['TAKIP_UYAP_FARKI_KARAR', 'TAKIP_UYAP_FARKI_GIDERILDI']);
  });

  it('düzeltme tek başına da açmaz: gerekçeli karar yazılana kadar ikisi de durur', async () => {
    const id = await masrafFarki();
    await sonuc([talepYollari(id)[0]]);
    await masrafiDuzelt(id);
    await ikisiDeDurur(id, BEKLIYOR);
    const gorunum = await durum(id);
    expect(gorunum).toMatchObject({ durum: 'KARAR_BEKLIYOR', kararVerebilir: true });
    expect(gorunum.farklar).toHaveLength(1);
    expect((await kararVer(id, { karar: 'UYAP_DOGRU', gerekce: GEREKCE, imza: gorunum.imza })).status).toBe(201);
    await ikisiDeCikar(id);
  });

  it('bağlı dosyada yalnız masraf faizliyse iki belge aynı isteği yazar: fark yoktur, ayrı cümle onayı beklenir; masraf "faiz işlemez" yapılınca ikisi de açılır', async () => {
    const id = await seedCase([{}, { ortak: { type: 'EXPENSE', amount: 61.17, ...KANUNI } }]);
    // Soru 53-A'dan önce talep masraf faizini yazamadığından bu dosya farklı sayılıyordu; belge bugün de çıkmaz
    const talep = talepYollari(id).filter(([ad]) => ad !== 'kayıtlı şablon');
    expect(await sonuc(talep)).toEqual(hepsi(talep, KARMA));
    for (const neden of Object.values(await sonuc([...talepYollari(id).slice(-1), ...uyapYollari(id)]))) expect(['ÜRETİLDİ', KAPI]).not.toContain(neden);
    expect(await durum(id)).toMatchObject({ durum: 'FARK_YOK', farklar: [] });
    expect(await kayitlar(id)).toHaveLength(0);
    await prisma.claimItem.updateMany({ where: { caseId: id, itemType: 'EXPENSE' }, data: { ...FAIZSIZ, interestAccrualStatus: 'NO_INTEREST' } });
    await ikisiDeCikar(id);
  });

  it('faizli ve faizsiz kalemi birlikte olan dosyada iki kapı da durur: fark kaydedilir, giderilince ayrı cümle onayı (soru 53-A) beklenir', async () => {
    const id = await seedCase([{ ortak: KANUNI }, { ortak: { type: 'EXPENSE', amount: 61.17 }, due: { amount: 70.02 }, bagli: false }]);
    await ikisiDeDurur(id, FARK);
    expect((await kayitlar(id)).map((k) => k.action)).toEqual(['TAKIP_UYAP_FARKI_TESPIT']);
    await kararVer(id, { karar: 'TAKIP_TALEBI_DOGRU', gerekce: GEREKCE, imza: (await durum(id)).imza });
    await masrafiDuzelt(id);
    const talep = talepYollari(id).filter(([ad]) => ad !== 'kayıtlı şablon');
    expect(await sonuc(talep)).toEqual(hepsi(talep, KARMA));
    // Kayıtlı şablon ayrı cümle yazamaz; kendi nedeniyle durur (soru 55-A)
    expect(await sonuc(talepYollari(id).slice(-1))).toEqual({ 'kayıtlı şablon': 'SABLON_FAIZ_BOLUMU_YAZILAMIYOR' });
    for (const neden of Object.values(await sonuc(uyapYollari(id)))) expect(neden).not.toBe('ÜRETİLDİ');
  });

  it('kapanan fark yeniden çıkarsa eski karar geçmez', async () => {
    const id = await masrafFarki();
    await kararVer(id, { karar: 'TAKIP_TALEBI_DOGRU', gerekce: GEREKCE, imza: (await durum(id)).imza });
    await masrafiDuzelt(id);
    await ikisiDeCikar(id);
    await prisma.due.updateMany({ where: { caseId: id, type: 'EXPENSE' }, data: { amount: 70.02 } });
    await ikisiDeDurur(id, FARK);
    await masrafiDuzelt(id);
    await ikisiDeDurur(id, BEKLIYOR);
  });

  it('karardan sonra başka bir fark çıkarsa yeni karar gerekir', async () => {
    const id = await masrafFarki();
    await kararVer(id, { karar: 'TAKIP_TALEBI_DOGRU', gerekce: GEREKCE, imza: (await durum(id)).imza });
    await prisma.due.updateMany({ where: { caseId: id, type: 'EXPENSE' }, data: { amount: 50.05 } });
    await ikisiDeDurur(id, FARK);
    await prisma.due.updateMany({ where: { caseId: id, type: 'EXPENSE' }, data: { amount: 61.17 } });
    await ikisiDeDurur(id, BEKLIYOR);
  });

  it('kararı yalnız etkin avukat verir; gerekçesiz, eski farkla ya da farksız dosyada karar yazılmaz', async () => {
    const id = await masrafFarki();
    const { imza } = await durum(id);
    const govde = { karar: 'TAKIP_TALEBI_DOGRU', gerekce: GEREKCE, imza };
    expect(await durum(id, users.yonetici)).toMatchObject({ kararVerebilir: false });
    for (const kisi of [users.yonetici, users.pasifAvukat, users.izleyici]) expect((await kararVer(id, govde, kisi)).status).toBe(403);
    expect((await kararVer(id, { ...govde, gerekce: '   kısa   ' })).status).toBe(400);
    expect((await kararVer(id, { ...govde, karar: 'ACILSIN' })).status).toBe(400);
    expect((await kararVer(id, { ...govde, imza: 'eski' })).status).toBe(409);
    expect((await kararVer(await seedCase([{}]), { ...govde, imza: '' })).status).toBe(409);
    expect((await kayitlar(id)).filter((k) => k.action.endsWith('KARAR'))).toHaveLength(0);
  });

  it('başka büronun ve dosyayı göremeyen kullanıcının uçları 404', async () => {
    const id = await masrafFarki();
    expect((await send(['', 'GET', `/template-engine/cases/${id}/uyap-farki`], users.yabanci)).status).toBe(404);
    process.env.OFFICE_CASE_VIEW_SCOPE_ENABLED = 'true';
    const kapsamDisi = (await prisma.user.create({ data: { tenantId, email: `fark-kapsamdisi-${suffix}@example.test`, name: 'Sentetik', surname: 'Kapsam', role: 'USER' } })).id;
    try {
      expect((await send(['', 'GET', `/template-engine/cases/${id}/uyap-farki`], kapsamDisi)).status).toBe(404);
      expect((await kararVer(id, { karar: 'UYAP_DOGRU', gerekce: GEREKCE, imza: 'x' }, kapsamDisi)).status).toBe(404);
    } finally {
      if (oncekiGorunum === undefined) delete process.env.OFFICE_CASE_VIEW_SCOPE_ENABLED;
      else process.env.OFFICE_CASE_VIEW_SCOPE_ENABLED = oncekiGorunum;
    }
  });

  it('aynı anda gelen belge istekleri tek tespit kaydı yazar', async () => {
    const id = await masrafFarki();
    await Promise.all(Array.from({ length: 6 }, (_, i) => send(talepYollari(id)[i % 3])));
    expect(await kayitlar(id)).toHaveLength(1);
  });

  it('UYAP çıktısı zaten verilemeyen dosyada (çek / senet kaydı) dışa aktarım satırları takip talebini kilitlemez', async () => {
    const id = await seedCase([{ due: KANUNI, bagli: false }], { type: 'BOND', proceedingType: 'CAMBIO' });
    await prisma.caseInstrument.create({ data: { tenantId, caseId: id, instrumentType: 'SENET', serialNo: 'SNT-1', issueDate: GUN, amount: 777.43, currency: 'TRY' } as never });
    expect((await send(talepYollari(id)[0])).status).toBe(200);
    expect((await send(uyapYollari(id)[0])).status).toBe(400);
  });

  it('kararla giderilemeyen farkta karar istenmez ve yazılmaz; neden söylenir (B-4)', async () => {
    const id = await seedCase([{ ortak: KANUNI, due: { interestType: 'YOKSUN', interestRate: null, amount: 778.43 }, bagli: false }]);
    await ikisiDeDurur(id, FARK);
    const gorunum = await durum(id);
    expect(gorunum).toMatchObject({ durum: 'FARK_VAR', kararVerebilir: false, karar: null, cozulemezNeden: expect.stringContaining('avukat kararı yazılarak giderilemez') });
    expect(json(await send(talepYollari(id)[0])).message).toContain(gorunum.cozulemezNeden); // kart ve indirme aynı nedeni yazar
    const red = await kararVer(id, { karar: 'TAKIP_TALEBI_DOGRU', gerekce: 'Yeterince uzun gerekçe.', imza: gorunum.imza });
    expect([red.status, json(red).code]).toEqual([409, 'TAKIP_UYAP_KARARLA_COZULMEZ']);
    // Kayıt giderilebilir hâle gelince eski farkın kararı yazılabilir
    await prisma.claimItem.updateMany({ where: { caseId: id }, data: { interestType: 'YASAL', interestTypeCode: 'LEGAL_3095', interestRate: 24 } });
    await prisma.due.updateMany({ where: { caseId: id }, data: { interestType: 'YASAL', interestRate: 24, amount: 777.43 } });
    expect(await durum(id)).toMatchObject({ durum: 'KARAR_BEKLIYOR', kararVerebilir: true, cozulemezNeden: null });
  });

  it('bütün kalemleri faizli dosyada neden doğru söylenir: cümle yalnız asıl alacağa faiz isteyebiliyor (B4)', async () => {
    const id = await seedCase([{ ortak: KANUNI }, { ortak: { ...KANUNI, type: 'EXPENSE', amount: 61.17 } }]);
    const { code, message } = json(await send(talepYollari(id)[0]));
    expect({ code, dogru: message.includes('asıl alacak dışındaki kalemlere de faiz isteniyor'), yanlis: message.includes('istenmeyen') }).toEqual({ code: KARMA, dogru: true, yanlis: false });
    expect(json(await send(['', 'GET', `/uyap-export/validate/${id}`])).errors[0]).toBe(message);
  });

  it('senet dosyasında UYAP denetimi yalnız senet nedenini söyler; çıkan takip talebine "oluşturulmadı" demez (B2)', async () => {
    const id = await seedCase([{ ortak: { ...KANUNI, interestType: null, interestRate: 36.5 }, kalem: { interestTypeCode: 'CONTRACTUAL', interestAccrualStatus: 'ACCRUES' } }], { type: 'BOND', proceedingType: 'CAMBIO' });
    await prisma.caseInstrument.create({ data: { tenantId, caseId: id, instrumentType: 'SENET', serialNo: 'SNT-2', issueDate: GUN, amount: 777.43, currency: 'TRY' } as never });
    const talep = await send(talepYollari(id)[0]);
    const { errors, farklar } = json(await send(['', 'GET', `/uyap-export/validate/${id}`]));
    expect({ talep: talep.status, farklar, yanlis: errors.filter((e: string) => e.includes('ikisi de oluşturulmadı')), senet: errors.some((e: string) => e.includes('çek / senet')) }).toEqual({ talep: 200, farklar: [], yanlis: [], senet: true });
    expect(await durum(id)).toMatchObject({ durum: 'FARK_YOK' });
  });

  it('takip tarihi düzenlenirse takip talebi yeni günü yazar, UYAP denetimi fark görmez', async () => {
    const id = await seedCase([{}]);
    expect((await request(app.getHttpServer()).put(`/cases/${id}`).set('x-test-user-id', users.yonetici).send({ startDate: '2026-03-05' })).status).toBe(200);
    const { status, body } = await request(app.getHttpServer()).get(`/template-engine/takip-talebi/case/${id}`).set('x-test-user-id', users.yonetici);
    expect({ status, yeniGun: String(body.content).includes('05.03.2026') }).toEqual({ status: 200, yeniGun: true });
    expect(await sonuc(uyapYollari(id))).toEqual(hepsi(uyapYollari(id), KAPI)); // gün değişimi iki belge arasında fark yaratmaz
  });

  it('ekran, oran / kod engelini ve karşılaştırılamayan dosyayı da söyler', async () => {
    const sabit = await seedCase([{ ortak: { ...KANUNI, interestType: 'SABIT' }, kalem: { interestTypeCode: 'COMMERCIAL_FIXED' } }]);
    expect((await durum(sabit)).engeller).toEqual([expect.stringContaining('sabit oranlı ticari faiz isteniyor')]); // avansın kodu doğrulandı (soru 22-A)
    const borclusuz = await seedCase([{}]);
    await prisma.caseDebtor.deleteMany({ where: { caseId: borclusuz } });
    expect(await durum(borclusuz)).toMatchObject({ durum: 'KARSILASTIRILAMADI', kararVerebilir: false });
  });
});

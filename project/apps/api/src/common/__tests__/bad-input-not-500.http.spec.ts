/**
 * Rota taramasında (r06i yetki matrisi) hatalı girdiye 500 dönen uçlar: girdi hatası 400, olmayan kayıt 404 verir; servis hatalı girdiyle
 * çağrılmaz. Gerçek HTTP ve denetleyiciler; servisler ve oturum taklittir, veritabanı yoktur.
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { PrismaService } from '../../prisma/prisma.service';
import { AiController } from '../../modules/ai/ai.controller';
import { AiDocumentService } from '../../modules/ai/ai-document.service';
import { AiService } from '../../modules/ai/ai.service';
import { JwtAuthGuard } from '../../modules/auth/guards/jwt-auth.guard';
import { ExchangeRateController } from '../../modules/exchange-rate/exchange-rate.controller';
import { ExchangeRateService } from '../../modules/exchange-rate/exchange-rate.service';
import { RuleLoaderService } from '../../modules/icrabot/v28-engine/rule-loader.service';
import { PublicInstitutionController } from '../../modules/public-institution/public-institution.controller';
import { PublicInstitutionService } from '../../modules/public-institution/public-institution.service';
import { ValidationGateController } from '../../modules/validation-gate/validation-gate.controller';
import { ValidationGateService } from '../../modules/validation-gate/validation-gate.service';

const institution = { findByCategory: jest.fn(async () => []), findByCity: jest.fn(async () => []), search: jest.fn(async () => []) };
const exchange = { getHistoricalRate: jest.fn(async () => null) };
const ai = { getSuggestions: jest.fn(async () => []) };
const policy = jest.fn((key: string) => `deger:${key}`);

describe('hatalı girdi 500 değil açık 400 alır', () => {
  let app: INestApplication;
  beforeAll(async () => {
    let builder = Test.createTestingModule({
      controllers: [AiController, ExchangeRateController, PublicInstitutionController, ValidationGateController],
      providers: [
        { provide: AiService, useValue: ai }, { provide: AiDocumentService, useValue: {} }, { provide: ExchangeRateService, useValue: exchange },
        { provide: PublicInstitutionService, useValue: institution }, { provide: ValidationGateService, useValue: { getPolicy: policy } },
        { provide: PrismaService, useValue: { permissionGrant: { findMany: async () => [] } } },
      ],
    }).useMocker(() => ({}));
    builder = builder.overrideGuard(JwtAuthGuard).useValue({
      canActivate: (context: any) => { context.switchToHttp().getRequest().user = { id: 'kisi', tenantId: 'buro', role: 'USER' }; return true; },
    });
    app = (await builder.compile()).createNestApplication({ logger: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.listen(0, '127.0.0.1');
  });
  afterAll(() => app.close());
  beforeEach(() => jest.clearAllMocks());

  it.each([[{}], [{ caseIds: null }], [{ caseIds: 'dosya' }], [{ caseIds: ['dosya', 7] }], [{ caseIds: [''] }]])('POST /ai/batch-suggest %j → 400', async (body) => {
    const response = await request(app.getHttpServer()).post('/ai/batch-suggest').send(body);
    expect([response.status, response.body.message]).toEqual([400, 'Öneri istenen dosyalar liste olarak gönderilmelidir.']);
    expect(ai.getSuggestions).not.toHaveBeenCalled();
  });

  it('POST /ai/batch-suggest boş listede boş sonuç verir', async () => {
    const response = await request(app.getHttpServer()).post('/ai/batch-suggest').send({ caseIds: [] });
    expect([response.status, response.body]).toEqual([201, { success: true, data: [] }]);
  });

  it.each([
    ['/exchange-rate/historical', 'Tarih takvimde olan bir gün olmalı (YYYY-AA-GG).'],
    ['/exchange-rate/historical?date=bugun', 'Tarih takvimde olan bir gün olmalı (YYYY-AA-GG).'],
    ['/exchange-rate/historical?date=2026-02-30', 'Tarih takvimde olan bir gün olmalı (YYYY-AA-GG).'],
    ['/public-institutions/by-category/yok-boyle', 'Kurum türü tanınmıyor.'],
    ['/public-institutions/by-category/toString', 'Kurum türü tanınmıyor.'],
    ['/public-institutions/by-category/BAKANLIK?limit=on', 'Kayıt sayısı 1 ile 1000 arasında bir tam sayı olmalıdır.'],
    ['/public-institutions/by-city/Ankara?limit=on', 'Kayıt sayısı 1 ile 1000 arasında bir tam sayı olmalıdır.'],
    ['/public-institutions/search?q=maliye&limit=0', 'Kayıt sayısı 1 ile 1000 arasında bir tam sayı olmalıdır.'],
    ['/validation-gate/policy', 'Sorulan politika anahtarı yazılmalıdır.'],
  ])('GET %s → 400', async (path, message) => {
    const response = await request(app.getHttpServer()).get(path);
    expect([response.status, response.body.message]).toEqual([400, message]);
    for (const service of [...Object.values(institution), exchange.getHistoricalRate, policy]) expect(service).not.toHaveBeenCalled();
  });

  it('geçerli istekler önceki gibi servise gider', async () => {
    const get = async (path: string) => (await request(app.getHttpServer()).get(path)).status;
    expect(await get('/exchange-rate/historical?date=2026-11-10&currency=eur')).toBe(200);
    expect(exchange.getHistoricalRate).toHaveBeenCalledWith('EUR', new Date('2026-11-10'));
    expect(await get('/public-institutions/by-category/BAKANLIK')).toBe(200);
    expect(institution.findByCategory).toHaveBeenCalledWith('BAKANLIK', 100);
    expect(await get('/public-institutions/search?q=maliye&limit=5')).toBe(200);
    expect(institution.search).toHaveBeenCalledWith('maliye', 5);
    expect((await request(app.getHttpServer()).get('/validation-gate/policy?key=check_policy.oran')).body).toEqual({ key: 'check_policy.oran', value: 'deger:check_policy.oran' });
  });
});

describe('kural sürümleri: olmayan paket ve kural 404 alır', () => {
  const loader = (pack: object | null, rule: object | null) => new (RuleLoaderService as any)({
    icrabotRulePack: { findFirst: async () => pack }, icrabotRule: { findFirst: async () => rule }, icrabotRuleRevision: { findMany: async () => [] },
  }) as RuleLoaderService;
  it.each([[null, null, 'Kural paketi bulunamadı.'], [{ id: 'p' }, null, 'Kural bulunamadı.']])('paket %j, kural %j', async (pack, rule, message) => {
    await expect(loader(pack, rule).getRuleVersions('paket', 'kural')).rejects.toMatchObject({ status: 404, message });
  });
  it('kayıtlı kuralın sürümleri döner', async () => {
    await expect(loader({ id: 'p' }, { id: 'k' }).getRuleVersions('paket', 'kural')).resolves.toEqual({ versions: [] });
  });
});

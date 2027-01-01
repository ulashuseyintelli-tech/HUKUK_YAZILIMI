import { INestApplication } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { refusalHttpApp } from '../../../common/__tests__/refusal-http-app.fixture';
import { GuidedOpenObserveService } from '../../permission-diagnostics/guided-open-observe.service';
import { UyapController } from '../uyap.controller';
import { UyapService } from '../uyap.service';
import { UyapXmlService } from '../uyap-xml.service';

/**
 * UYAP bağlantısı yokken sorgu uçları "başarılı" dönüyordu: tebligat ve MTS "PENDING", borçlunun mal varlığı boş liste (mal varlığı yok gibi),
 * bağlantı "kurulu". Sorgu yapılmadıysa sonuç verilmez; yerel istek izi (UyapRequestLog) FAILED olarak kalır.
 */
describe('UYAP sorguları — bağlantı yokken sonuç uydurulmaz', () => {
  let app: INestApplication;
  let http: Awaited<ReturnType<typeof refusalHttpApp>>['http'];
  let errorLog: unknown[];
  const logs: any[] = [];
  const reported: unknown[] = [];

  beforeAll(async () => {
    const prisma: any = {
      uyapRequestLog: {
        create: async ({ data }: any) => { logs.push({ ...data }); return { id: String(logs.length - 1) }; },
        update: async ({ where, data }: any) => Object.assign(logs[Number(where.id)], data),
      },
      case: { findFirst: async () => ({ id: 'dosya', status: 'ACTIVE', uyapDosyaId: null }) },
    };
    // Yalnız prisma ve hata bildiricisi kullanılır; gönderim bağımlılıkları sorgu uçlarında çalışmaz.
    const service: UyapService = Object.create(UyapService.prototype);
    Object.assign(service, { prisma, errorReporter: { report: async (entry: unknown) => { reported.push(entry); } }, logger: { log: () => undefined, debug: () => undefined, warn: () => undefined, error: () => undefined } });
    (service as any).getStats = async () => ({});
    ({ app, http, errorLog } = await refusalHttpApp({ controllers: [UyapController], providers: [{ provide: UyapService, useValue: service }, { provide: PrismaService, useValue: prisma }, { provide: UyapXmlService, useValue: {} }, { provide: GuidedOpenObserveService, useValue: {} }] }));
  });
  afterAll(async () => { await app?.close(); });

  it.each([
    ['get', '/uyap/tebligat/teb-1', undefined],
    ['get', '/uyap/mts/MTS-1', undefined],
    ['post', '/uyap/debtor/assets', { debtorIdentityNo: '10000000146', caseId: 'dosya' }],
    ['get', '/uyap/lawsuit/status/EVK-1', undefined],
  ] as const)('%s %s: sorgulanmadığı açıkça söylenir', async (method, path, body) => {
    const from = logs.length;
    const res = await http()[method](path).send(body);
    expect(res.status).toBe(method === 'post' ? 201 : 200);
    expect(res.body).toEqual({ success: false, requestId: expect.any(String), errorCode: 'UYAP_QUERY_UNAVAILABLE', errorMessage: expect.stringContaining('sorgulanamadı') });
    expect(logs.slice(from)).toEqual([expect.objectContaining({ status: 'FAILED', tenantId: 'buro-sentetik', errorMessage: expect.stringContaining('sorgulanamadı') })]);
  });

  it('dosya durumu: yerel durum döner; UYAP durumu ve eşitleme zamanı uydurulmaz, sorgu başarılı sayılmaz', async () => {
    const from = logs.length;
    const { body } = await http().get('/uyap/case/dosya/status');
    expect(body).toMatchObject({ success: false, errorCode: 'UYAP_QUERY_UNAVAILABLE', errorMessage: expect.stringContaining('sorgulanamadı') });
    expect(logs.slice(from)).toEqual([expect.objectContaining({ status: 'FAILED', errorMessage: expect.stringContaining('sorgulanamadı') })]);
    expect(body.data).toMatchObject({ localStatus: 'ACTIVE', uyapStatus: null, lastSync: null });
  });

  it('bağlantı durumu: kurulu değil', async () => {
    expect((await http().get('/uyap/status')).body).toMatchObject({ connected: false, mode: 'STUB' });
  });

  it('çağıranı olmayan iki yöntem de onay uydurmaz', async () => {
    const service = app.get(UyapService);
    expect(await service.verifyUserEsignature('kisi', 'sertifika')).toMatchObject({ success: false, errorCode: 'UYAP_QUERY_UNAVAILABLE' });
    expect(await service.fetchCaseFromUyap('uyap-1')).toMatchObject({ success: false, errorCode: 'UYAP_QUERY_UNAVAILABLE' });
  });

  it('bağlantının olmaması hata günlüğünü doldurmaz', () => {
    expect(errorLog).toEqual([]);
    expect(reported).toEqual([]);
  });
});

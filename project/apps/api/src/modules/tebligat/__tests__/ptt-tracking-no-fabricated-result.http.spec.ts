import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { AllExceptionsFilter } from '../../error-log/filters/all-exceptions.filter';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PTT_TRACKING_UNAVAILABLE, PttTrackingService } from '../ptt-tracking.service';
import { TebligatController } from '../tebligat.controller';
import { TebligatService } from '../tebligat.service';
import { UetsService } from '../uets.service';

/**
 * PTT barkod sorgusu: gerçek bağlantı yokken uçlar barkodun son hanesinden "TESLIM_EDILDI", alıcı adı ve teslim günü uyduruyordu.
 * Gerçek denetleyici ve gerçek PttTrackingService kullanılır; tebligat servisine hiç dokunulmadığı (kayıt yazılmadığı) da ölçülür.
 */
describe('PTT barkod sorgusu — bağlantı yokken sonuç uydurulmaz', () => {
  let app: INestApplication;
  const touched: string[] = [];
  const errorLog: unknown[] = [];
  const tebligat = new Proxy({}, {
    get: (_, key) => (typeof key === 'symbol' || key === 'then' || /^on|^before/.test(key) ? undefined : () => { touched.push(key); return {}; }),
  });

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [TebligatController],
      providers: [PttTrackingService, { provide: TebligatService, useValue: tebligat }, { provide: UetsService, useValue: {} }],
    }).overrideGuard(JwtAuthGuard).useValue({
      canActivate: (ctx: any) => {
        ctx.switchToHttp().getRequest().user = { tenantId: 'buro-sentetik', id: 'kisi-sentetik', role: 'LAWYER' };
        return true;
      },
    }).compile();
    app = module.createNestApplication();
    app.useLogger(false);
    app.useGlobalFilters(new AllExceptionsFilter({ log: async (entry: unknown) => { errorLog.push(entry); } } as never, { shouldPersist: () => false } as never));
    await app.init();
  });
  afterAll(async () => { await app?.close(); });

  const expectRefusal = (res: request.Response) => {
    expect(res.status).toBe(409);
    expect(res.body.code).toBe(PTT_TRACKING_UNAVAILABLE);
    expect(res.body.message).toContain('PTT sorgusu yapılamadı');
    expect(JSON.stringify(res.body)).not.toMatch(/TESLIM|ALICI|KONUTTA|ISYERI|ISTANBUL|DAGITIM|mappedResult|deliveryDate|recipientName/);
  };

  // Uydurma sonuç son haneye göre seçiliyordu: on hanenin hepsi denenir
  it.each(Array.from({ length: 10 }, (_, digit) => `KP0000000000${digit}`))('GET /tebligat/ptt-track/%s açıkça reddeder', async (barcode) => {
    expectRefusal(await request(app.getHttpServer()).get(`/tebligat/ptt-track/${barcode}`));
  });

  it('POST /tebligat/ptt-track-bulk açıkça reddeder; boş liste de başarı sayılmaz', async () => {
    for (const barcodeNos of [['KP00000000000', 'KP00000000001'], []]) {
      expectRefusal(await request(app.getHttpServer()).post('/tebligat/ptt-track-bulk').send({ barcodeNos }));
    }
  });

  // Bağlantının kurulu olmaması beklenen durumdur: düğmeye her basış hata günlüğünü doldurup gerçek hataları gizlemez
  it('ret, sunucu hatası olarak hata günlüğüne yazılmaz', () => expect(errorLog).toEqual([]));

  it('ret sırasında tebligat kaydına dokunulmaz', () => expect(touched).toEqual([]));
});

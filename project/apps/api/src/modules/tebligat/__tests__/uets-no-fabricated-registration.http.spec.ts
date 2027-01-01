import { INestApplication } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { refusalHttpApp } from '../../../common/__tests__/refusal-http-app.fixture';
import { PttTrackingService } from '../ptt-tracking.service';
import { TebligatController } from '../tebligat.controller';
import { TebligatService } from '../tebligat.service';
import { UetsService } from '../uets.service';

/**
 * UETS/KEP: bağlantı yokken kayıt sorgusu her numarayı "kayıtlı" sayıp alıcı adı ve adres uyduruyor, kanal seçimi de buna dayanıyordu.
 * Gerçek denetleyici ve UetsService kullanılır; tebligat servisinden yalnız gönderim uçlarının okuduğu satır sağlanır.
 */
describe('UETS/KEP — bağlantı yokken kayıt, adres, kanal ve teslim uydurulmaz', () => {
  let app: INestApplication;
  let http: Awaited<ReturnType<typeof refusalHttpApp>>['http'];
  let errorLog: unknown[];
  const touched: string[] = [];
  const tebligat = { findById: async () => { touched.push('findById'); return { recipientTcVkn: '1000000010', recipientName: 'Sentetik Alıcı' }; } };

  beforeAll(async () => {
    ({ app, http, errorLog } = await refusalHttpApp({
      controllers: [TebligatController],
      providers: [UetsService, { provide: PrismaService, useValue: {} }, { provide: TebligatService, useValue: tebligat }, { provide: PttTrackingService, useValue: {} }],
    }));
  });
  afterAll(async () => { await app?.close(); });

  const FABRICATED = /ALICI|isRegistered":true|@uets|@hs01|kep\.tr|TESLIM|deliveredAt|uetsNo":"[A-Z]*\d{6}/;

  // 10 hane tüzel kişi, 11 hane gerçek kişi: eskiden ayrı ayrı uyduruluyordu
  it.each(['1000000010', '10000000146'])('kayıt ve kanal sorgusu (%s): bilinmiyor; kayıtlı ya da kayıtsız denmez', async (no) => {
    for (const path of [`/tebligat/uets-check/${no}`, `/tebligat/electronic-channel/${no}`]) {
      const res = await http().get(path);
      expect([path, res.status]).toEqual([path, 409]);
      expect(res.body.code).toBe('UETS_REGISTRATION_UNKNOWN');
      expect(res.body.message).toContain('bilinmiyor');
      expect(JSON.stringify(res.body)).not.toMatch(FABRICATED);
    }
  });

  it.each(['send-uets', 'send-kep'])('%s: gönderilmediği ve nedeni söylenir; alıcı hakkında hüküm verilmez', async (path) => {
    const res = await http().post(`/tebligat/teb-1/${path}`).send({ subject: 'Konu', content: 'Metin' });
    expect(res.body).toEqual({ success: false, errorMessage: expect.stringMatching(/gönderilmedi.*bağlantısı henüz kurulu değil/) });
    expect(JSON.stringify(res.body)).not.toMatch(FABRICATED);
  });

  it('durum sorgusu: sorgulanamadığı söylenir, "gönderildi" denmez', async () => {
    const res = await http().get('/tebligat/uets-status/ELEKTRONIK-1');
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('UETS_STATUS_UNAVAILABLE');
    expect(JSON.stringify(res.body)).not.toMatch(/GONDERILDI|TESLIM/);
  });

  it('toplu gönderim: her satır nedeniyle birlikte "gönderilmedi" döner', async () => {
    const row = { recipientTcVkn: '1000000010', recipientName: 'Sentetik Alıcı', subject: 'Konu', content: 'Metin' };
    const result = await app.get(UetsService).sendBulkElectronic([{ tebligatId: 'a', ...row }, { tebligatId: 'b', ...row }]);
    expect([...result.values()]).toEqual([1, 2].map(() => ({ success: false, errorMessage: expect.stringContaining('bilinmiyor') })));
  });

  it('beklenen ret hata günlüğüne sunucu hatası olarak yazılmaz; tebligat kaydı yalnız okunur', () => {
    expect(errorLog).toEqual([]);
    expect(new Set(touched)).toEqual(new Set(['findById']));
  });
});

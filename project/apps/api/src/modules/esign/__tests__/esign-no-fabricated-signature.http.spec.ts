import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as request from 'supertest';
import { PrismaService } from '../../../prisma/prisma.service';
import { refusalHttpApp } from '../../../common/__tests__/refusal-http-app.fixture';
import { ESignController } from '../esign.controller';
import { ESignService } from '../esign.service';

/**
 * E-imza: sağlayıcı ayarlanmamışken uçlar belgeyi "imzalandı", imzayı "geçerli" gösteriyor ve günlüğe SUCCESS yazıyordu.
 * Gerçek denetleyici ve servis kullanılır. Sağlayıcı ayarlıysa da başarı yalnız sağlayıcının verdiği kanıtla (imzalı belge) yazılır.
 */
const DOCUMENT = { documentId: 'belge', documentName: 'dilekce.pdf', documentContent: 'YmVsZ2U=', signerId: 'dosya', signerName: 'Sentetik Vekil', signerTcNo: '10000000146', signatureType: 'QUALIFIED' };
const REAL = { ESIGN_API_URL: 'https://imza.test.invalid', ESIGN_API_KEY: 'sentetik', ESIGN_API_SECRET: 'sentetik' };

describe('E-imza — imza, durum ve doğrulama uydurulmaz', () => {
  let app: INestApplication | undefined;
  let rows: { status: string; provider: string; tenantId?: string; transactionId?: string; signedAt?: Date; completedAt?: Date; errorCode?: string; errorMessage?: string }[];
  /** 'sonuc': yalnız sonucun tamamını yazan güncelleme düşer. */
  let writeFails: boolean | 'sonuc' = false;
  let errorLog: unknown[];
  const nodeEnv = process.env.NODE_ENV;
  const realFetch = global.fetch;

  const open = async (env: Record<string, string>) => {
    rows = [];
    const esignLog = {
      create: async ({ data }: any) => { rows.push({ ...data }); return { id: String(rows.length - 1) }; },
      update: async ({ where, data }: any) => {
        // Prisma gibi: geçersiz tarih ya da bağlantı hatası, sunucu yolunu da içeren ham iletiyle düşer.
        if (writeFails === true || (writeFails && data.status) || (data.signedAt && Number.isNaN(data.signedAt.getTime()))) throw new Error('Invalid `this.prisma.esignLog.update()` invocation in D:\\sunucu\\esign.service.ts');
        return Object.assign(rows[Number(where.id)], data);
      },
      updateMany: async ({ where, data }: any) => {
        if (writeFails) throw new Error('D:\\sunucu\\esign.service.ts');
        const hit = rows.filter((row) => Object.entries(where).every(([key, value]) => (row as any)[key] === value));
        hit.forEach((row) => Object.assign(row, data));
        return { count: hit.length };
      },
      findFirst: async ({ where }: any) => rows.find((row) => Object.entries(where).every(([key, value]) => (row as any)[key] === value)) ?? null,
      count: async ({ where = {} }: any = {}) => rows.filter((row) =>
        (!where.tenantId || row.tenantId === where.tenantId) && (!where.status || row.status === where.status) && (!where.provider?.not || row.provider !== where.provider.not)).length,
    };
    const opened = await refusalHttpApp({
      controllers: [ESignController],
      providers: [ESignService, { provide: ConfigService, useValue: { get: (key: string) => env[key] } }, { provide: PrismaService, useValue: { esignLog } }],
    });
    app = opened.app;
    errorLog = opened.errorLog;
    return opened.http;
  };
  const providerAnswers = (body: unknown) => { global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => body }) as never; };

  afterEach(async () => {
    process.env.NODE_ENV = nodeEnv;
    global.fetch = realFetch;
    writeFails = false;
    await app?.close();
    app = undefined;
  });

  const UNCONFIGURED: [string, Record<string, string>, string][] = [
    ['ayar hiç yok', {}, 'production'],
    ['ayar hiç yok (test ortamı)', {}, 'test'],
    ['mock, canlı ortam', { ESIGN_PROVIDER: 'mock' }, 'production'],
    ['mock, geliştirme ortamı', { ESIGN_PROVIDER: 'mock' }, 'development'],
    ['tanınmayan sağlayıcı adı', { ESIGN_PROVIDER: 'eguvenn', ...REAL }, 'production'],
    ['sağlayıcı seçili, bağlantı bilgisi yok', { ESIGN_PROVIDER: 'eguven' }, 'production'],
  ];
  it.each(UNCONFIGURED)('%s: bütün uçlar açık nedenle reddeder; kayıt yazılmaz', async (_name, env, environment) => {
    process.env.NODE_ENV = environment;
    const http = await open(env);
    for (const res of [
      await http().post('/esign/sign').send(DOCUMENT),
      await http().post('/esign/sign/bulk').send({ requests: [DOCUMENT, DOCUMENT] }),
      await http().post('/esign/sign/bulk').send({ requests: [] }),
      await http().get('/esign/status/ISLEM-1'),
      await http().post('/esign/verify').send({ signedDocument: 'YmVsZ2U=' }),
    ]) {
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('ESIGN_UNAVAILABLE');
      expect(res.body.message).toContain('E-imza bağlantısı kurulu değil');
      expect(JSON.stringify(res.body)).not.toMatch(/SIGNED|MOCK|isValid|signedDocument|certificate/);
    }
    expect(rows).toEqual([]);
    expect(errorLog).toEqual([]);
    expect((await http().get('/esign/status')).body).toMatchObject({ provider: 'none', configured: false });
  });

  it('taklit imza yalnız test ortamında ve açıkça istenince çalışır; gerçek imza sayısına girmez', async () => {
    const http = await open({ ESIGN_PROVIDER: 'mock' });
    expect((await http().post('/esign/sign').send(DOCUMENT)).body).toMatchObject({ success: true, provider: 'mock' });
    expect((await http().get('/esign/status')).body).toMatchObject({ provider: 'mock', configured: false, stats: { total: 0, success: 0 } });
  });

  const sign = async (provider: string, answer: unknown) => {
    const http = await open({ ESIGN_PROVIDER: provider, ...REAL });
    providerAnswers(answer);
    return (await http().post('/esign/sign').send(DOCUMENT)).body;
  };

  it.each([
    ['turkcell', { resultCode: '0', transactionId: 'T-1' }],
    ['eguven', { success: true, transactionId: 'T-1' }],
    ['etugra', { basarili: true, islemId: 'T-1' }],
  ])('%s: istek alındı ama imzalı belge yok → imzalandı denmez', async (provider, answer) => {
    expect(await sign(provider, answer)).toMatchObject({ success: true, status: 'PENDING', transactionId: 'T-1' });
    expect(rows).toEqual([expect.objectContaining({ status: 'PENDING', provider })]);
    expect(rows[0].completedAt).toBeUndefined();
    expect(rows[0].signedAt).toBeUndefined();
  });

  it.each([
    ['turkcell', { resultCode: '0' }],
    ['eguven', { success: true }],
    ['etugra', { basarili: true }],
  ])('%s: ne imzalı belge ne işlem numarası var → başarısız', async (provider, answer) => {
    expect(await sign(provider, answer)).toMatchObject({ success: false, status: 'FAILED', errorCode: 'ESIGN_NO_RECEIPT' });
    expect(rows).toEqual([expect.objectContaining({ status: 'FAILED' })]);
  });

  it('etugra: imza zamanı ve imzacı sağlayıcıdan gelmiyorsa uydurulmaz; geliyorsa aynen yazılır', async () => {
    const body = await sign('etugra', { basarili: true, islemId: 'T-1', imzaliPdf: 'UERG' });
    expect(body).toMatchObject({ success: true, status: 'SIGNED', signedDocument: 'UERG' });
    expect(body.signatureInfo).toBeUndefined();
    expect(rows[0]).toMatchObject({ status: 'SUCCESS', signedAt: undefined });
    await app?.close();
    await sign('etugra', { basarili: true, islemId: 'T-2', imzaliPdf: 'UERG', imzaTarihi: '2026-01-05T10:00:00.000Z' });
    expect(rows[0].signedAt).toEqual(new Date('2026-01-05T10:00:00.000Z'));
  });

  it.each(['31.12.2026 10:00', '05.01.2026 10:00', '2026-01-05', '2026-01-05T10:00:00', '2026-02-30T10:00:00Z', 1767600000000])('etugra: kesin olmayan imza zamanı (%s) yazılmaz; imza sonucu kaybolmaz', async (imzaTarihi) => {
    const body = await sign('etugra', { basarili: true, islemId: 'T-1', imzaliPdf: 'UERG', imzaTarihi });
    expect(body).toMatchObject({ success: true, status: 'SIGNED', signedDocument: 'UERG', transactionId: 'T-1' });
    expect(body.signatureInfo).toBeUndefined();
    expect(rows[0]).toMatchObject({ status: 'SUCCESS', transactionId: 'T-1', signedAt: undefined });
    const status = await (async () => {
      providerAnswers({ durum: 'IMZALANDI', imzaliPdf: 'UERG', imzaTarihi });
      return (await request(app!.getHttpServer()).get('/esign/status/T-1')).body;
    })();
    expect(status).toEqual({ transactionId: 'T-1', status: 'SIGNED', signedDocument: 'UERG' });
  });

  it('eguven: imza bilgisindeki kesin olmayan zaman kaydı düşürmez ve yazılmaz; kesin olan yazılır', async () => {
    const answer = (signedAt: string) => ({ success: true, transactionId: 'T-1', signedDocument: 'UERG', signatureInfo: { signerName: 'Sentetik Vekil', signedAt } });
    const body = await sign('eguven', answer('31.12.2026 10:00'));
    expect(body).toMatchObject({ status: 'SIGNED', signatureInfo: { signerName: 'Sentetik Vekil' } });
    expect(body.signatureInfo.signedAt).toBeUndefined();
    expect(rows[0]).toMatchObject({ status: 'SUCCESS', signedAt: undefined });
    await app?.close();
    await sign('eguven', answer('2026-01-05T13:00:00+03:00'));
    expect(rows[0].signedAt).toEqual(new Date('2026-01-05T10:00:00.000Z'));
  });

  it('sonuç kayda yazılamazsa sağlayıcının verdiği imza korunur, yazılamadığı söylenir; ham hata istemciye gitmez', async () => {
    writeFails = true;
    const body = await sign('etugra', { basarili: true, islemId: 'T-1', imzaliPdf: 'UERG' });
    expect(body).toMatchObject({ success: true, status: 'SIGNED', signedDocument: 'UERG', transactionId: 'T-1', recordWarning: expect.stringContaining('kayda yazılamadı') });
    expect(JSON.stringify(body)).not.toMatch(/prisma|sunucu|esign\.service/i);
  });

  it('sonuç yazılamazsa işlem numarası ayrıca yazılır: kullanıcıya verilen numara sorgulanabilir ve kayıt sorguyla sonuçlanır', async () => {
    writeFails = 'sonuc';
    const body = await sign('eguven', { success: true, transactionId: 'T-9' });
    expect(body.recordWarning).toBe('E-imza sonucu kayda yazılamadı. Belgeyi yeniden imzalatmayın. İşlem numarası: T-9');
    writeFails = false;
    providerAnswers({ status: 'SIGNED', signedDocument: 'UERG' });
    const status = await request(app!.getHttpServer()).get('/esign/status/T-9');
    expect([status.status, status.body.status]).toEqual([200, 'SIGNED']);
    expect(rows).toEqual([expect.objectContaining({ status: 'SUCCESS', transactionId: 'T-9' })]);
  });

  it('işlem numarası da yazılamazsa uyarı numaranın buradan sorgulanamayacağını söyler', async () => {
    writeFails = true;
    const body = await sign('eguven', { success: true, transactionId: 'T-9' });
    expect(body).toMatchObject({ success: true, status: 'PENDING', transactionId: 'T-9' });
    expect(body.recordWarning).toContain('Belgeyi yeniden imzalatmayın. İşlem numarası: T-9');
    expect(body.recordWarning).toContain('buradan sorgulanamaz; imzayı sağlayıcının kendi ekranından izleyin');
    expect((await request(app!.getHttpServer()).get('/esign/status/T-9')).status).toBe(404);
  });

  const STATUS_ANSWERS: [string, string, object, object][] = [
    ['turkcell', 'SIGNED', { status: '0', signedDocument: 'UERG', signedAt: '2026-01-05T10:00:00Z' }, { status: 'SUCCESS', signedAt: new Date('2026-01-05T10:00:00Z') }],
    ['etugra', 'REJECTED', { durum: 'REDDEDILDI' }, { status: 'FAILED', errorCode: 'ESIGN_REJECTED', errorMessage: expect.stringContaining('reddetti') }],
    ['eguven', 'EXPIRED', { status: 'EXPIRED' }, { status: 'FAILED', errorCode: 'ESIGN_EXPIRED', errorMessage: expect.stringContaining('süresi doldu') }],
  ];
  it.each(STATUS_ANSWERS)('%s: bekleyen imza %s bildirilince kayıt sonuçlanır; yalnız kendi bürosu ve aynı sağlayıcı', async (provider, reported, answer, expected) => {
    const http = await open({ ESIGN_PROVIDER: provider, ...REAL });
    const pending = { status: 'PENDING', provider, tenantId: 'buro-sentetik', transactionId: 'T-1' };
    rows.push({ ...pending }, { ...pending, tenantId: 'baska-buro' }, { ...pending, provider: 'baska' }, { ...pending, transactionId: 'T-2' }, { ...pending, status: 'SUCCESS' });
    const others = rows.slice(1).map((row) => ({ ...row }));
    providerAnswers(answer);
    expect((await http().get('/esign/status/T-1')).body.status).toBe(reported);
    expect(rows[0]).toMatchObject({ ...expected, completedAt: expect.any(Date) });
    expect(rows.slice(1)).toEqual(others);
  });

  it('durum sorgusu bekliyor ya da belirsizse kayıt değişmez; kayıt yazılamasa da durum döner', async () => {
    const http = await open({ ESIGN_PROVIDER: 'eguven', ...REAL });
    rows.push({ status: 'PENDING', provider: 'eguven', tenantId: 'buro-sentetik', transactionId: 'T-1' });
    for (const status of ['PENDING', 'BILINMEYEN']) {
      providerAnswers({ status });
      await http().get('/esign/status/T-1');
    }
    writeFails = true;
    providerAnswers({ status: 'SIGNED' });
    expect((await http().get('/esign/status/T-1')).body).toEqual({ transactionId: 'T-1', status: 'SIGNED' });
    expect(rows).toEqual([{ status: 'PENDING', provider: 'eguven', tenantId: 'buro-sentetik', transactionId: 'T-1' }]);
  });

  it('etugra: doğrulamadaki imza zamanı kesin değilse yanlış tarihe çevrilmez', async () => {
    const http = await open({ ESIGN_PROVIDER: 'etugra', ...REAL });
    providerAnswers({ gecerli: true, imzaciBilgisi: { adSoyad: 'Sentetik Vekil', imzaTarihi: '05.01.2026 10:00' } });
    expect((await http().post('/esign/verify').send({ signedDocument: 'UERG' })).body).toEqual({ isValid: true, signerInfo: { name: 'Sentetik Vekil' } });
  });

  it.each(['eguven', 'etugra'])('%s: doğrulama yanıtı geçerli demiyorsa imza geçerli sayılmaz', async (provider) => {
    const http = await open({ ESIGN_PROVIDER: provider, ...REAL });
    for (const answer of [{}, { isValid: 'evet', gecerli: 'evet' }]) {
      providerAnswers(answer);
      expect((await http().post('/esign/verify').send({ signedDocument: 'UERG' })).body).toMatchObject({ isValid: false });
    }
    providerAnswers({ isValid: true, gecerli: true });
    expect((await http().post('/esign/verify').send({ signedDocument: 'UERG' })).body).toMatchObject({ isValid: true });
  });

  it('eguven: tanınmayan durum "imzalandı" gibi aktarılmaz', async () => {
    const http = await open({ ESIGN_PROVIDER: 'eguven', ...REAL });
    rows.push({ status: 'PENDING', provider: 'eguven', tenantId: 'buro-sentetik', transactionId: 'T-1' });
    for (const [status, expected] of [['SIGNED', 'SIGNED'], ['BILINMEYEN', 'ERROR'], [undefined, 'ERROR']]) {
      providerAnswers({ status });
      expect((await http().get('/esign/status/T-1')).body.status).toBe(expected);
    }
  });

  it('sayaçlar yalnız isteyenin bürosunu sayar', async () => {
    const http = await open({ ESIGN_PROVIDER: 'eguven', ...REAL });
    const row = (tenantId: string | undefined, status: string) => ({ status, provider: 'eguven', tenantId });
    rows.push(row('buro-sentetik', 'PENDING'), row('buro-sentetik', 'SUCCESS'), row('buro-sentetik', 'FAILED'), row('baska-buro', 'FAILED'), row('baska-buro', 'PENDING'), row(undefined, 'SUCCESS'));
    expect((await http().get('/esign/status')).body.stats).toEqual({ total: 3, pending: 1, success: 1, failed: 1 });
  });

  it('başka büronun, başka sağlayıcının ya da kayıtsız işlemin durumu aynı 404tür; sağlayıcıya sorulmaz', async () => {
    const http = await open({ ESIGN_PROVIDER: 'eguven', ...REAL });
    rows.push(
      { status: 'PENDING', provider: 'eguven', tenantId: 'baska-buro', transactionId: 'T-BASKA' },
      { status: 'PENDING', provider: 'turkcell', tenantId: 'buro-sentetik', transactionId: 'T-SAGLAYICI' },
    );
    providerAnswers({ status: 'SIGNED', signedDocument: 'UERG' });
    const answers = [];
    for (const id of ['T-BASKA', 'T-SAGLAYICI', 'T-YOK']) { const res = await http().get(`/esign/status/${id}`); answers.push([res.status, res.body.message]); }
    expect(answers).toEqual(Array(3).fill([404, 'E-imza işlemi bulunamadı']));
    expect(global.fetch).not.toHaveBeenCalled();
    expect(rows.map((row) => row.status)).toEqual(['PENDING', 'PENDING']);
  });

  it.each(['eguven', 'turkcell', 'etugra'])('%s: ağ hatasının ham metni imza, durum ve doğrulama yanıtına ve kayda girmez', async (provider) => {
    const http = await open({ ESIGN_PROVIDER: provider, ...REAL });
    global.fetch = jest.fn().mockRejectedValue(new Error('connect ECONNREFUSED 10.0.0.7:8443 imza.test.invalid')) as never;
    rows.push({ status: 'PENDING', provider, tenantId: 'buro-sentetik', transactionId: 'T-1' });
    const status = (await http().get('/esign/status/T-1')).body;
    const signed = (await http().post('/esign/sign').send(DOCUMENT)).body;
    const verified = (await http().post('/esign/verify').send({ signedDocument: 'UERG' })).body;
    expect([status.status, signed.status, signed.errorCode, verified.isValid]).toEqual(['ERROR', 'FAILED', 'NETWORK_ERROR', false]);
    for (const answer of [status, signed, verified]) expect(answer.errorMessage).toContain('E-imza sağlayıcısından yanıt alınamadı');
    expect(JSON.stringify([status, signed, verified, rows])).not.toMatch(/ECONNREFUSED|10\.0\.0\.7|test\.invalid/);
  });
});
